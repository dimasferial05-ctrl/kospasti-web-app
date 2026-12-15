import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import {
  verifyMidtransSignature,
  evaluateMidtransStatus,
} from "@/lib/midtrans";
import {
  appendAuditNote,
  calculateExpectedBookingGrossAmount,
  calculateExpectedInvoiceGrossAmount,
  canBookingTransition,
  canInvoiceTransition,
  INVOICE_PAYABLE_STATUSES,
  isGrossAmountMatch,
} from "@/lib/midtrans-webhook";
import { fulfillPaidBooking } from "@/lib/payment-fulfillment";
import {
  detachRefundedInvoicePayoutFromBatch,
  enqueueInvoiceToPayoutBatch,
} from "@/lib/payout-batch-service";
import { sendWhatsAppMessage } from "@/lib/whatsapp";
import { createInAppNotification } from "@/lib/notifications";
import { RESERVED_BOOKING_STATUSES } from "@/lib/booking-statuses";

function isMissingField(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    String(value).trim() === ""
  );
}

export async function POST(request: Request) {
  let webhookEventId: string | null = null;

  const finalizeWebhookEvent = async (
    processingStatus: "PROCESSED" | "IGNORED" | "FAILED",
    errorMessage?: string
  ) => {
    if (!webhookEventId) return;
    try {
      await prisma.webhookEvent.update({
        where: { id: webhookEventId },
        data: {
          processing_status: processingStatus,
          error_message: errorMessage ? errorMessage.slice(0, 500) : null,
          processed_at: new Date(),
        },
      });
    } catch (auditErr) {
      console.warn(
        "[MIDTRANS WEBHOOK] Gagal memperbarui status audit WebhookEvent:",
        auditErr
      );
    }
  };

  try {
    const payload = await request.json().catch(() => null);

    if (!payload || typeof payload !== "object") {
      return NextResponse.json(
        { error: "Payload not provided or invalid JSON" },
        { status: 400 }
      );
    }

    const {
      order_id,
      status_code,
      gross_amount,
      signature_key,
      transaction_status,
      fraud_status,
      payment_type,
      transaction_id,
      refund_amount,
    } = payload as Record<string, unknown>;

    if (
      isMissingField(order_id) ||
      isMissingField(status_code) ||
      isMissingField(gross_amount) ||
      isMissingField(signature_key) ||
      isMissingField(transaction_status)
    ) {
      return NextResponse.json(
        { error: "Missing required signature validation fields" },
        { status: 400 }
      );
    }

    const rawOrderId = String(order_id).trim();
    const rawStatusCode = String(status_code).trim();
    const rawSignatureKey = String(signature_key).trim();
    const cleanTransactionStatus = String(transaction_status)
      .trim()
      .toLowerCase();
    const cleanFraudStatus =
      typeof fraud_status === "string" && fraud_status.trim()
        ? fraud_status.trim()
        : undefined;
    const cleanPaymentType =
      typeof payment_type === "string" && payment_type.trim()
        ? payment_type.trim()
        : null;
    const cleanTransactionId =
      typeof transaction_id === "string" && transaction_id.trim()
        ? transaction_id.trim()
        : null;

    // LAPIS 1: Verifikasi tanda tangan digital SHA-512 (timingSafeEqual)
    const isValidSignature = verifyMidtransSignature(
      rawOrderId,
      rawStatusCode,
      gross_amount as string | number,
      rawSignatureKey
    );

    if (!isValidSignature) {
      console.warn(
        `[MIDTRANS WEBHOOK WARNING] Tanda tangan tidak valid untuk order_id: ${rawOrderId}`
      );
      return NextResponse.json(
        { error: "Invalid signature key" },
        { status: 401 }
      );
    }

    // LAPIS 2: Deduplikasi & Audit Log berbasis (transaction_id, transaction_status)
    if (cleanTransactionId) {
      const existingEvent = await prisma.webhookEvent.findUnique({
        where: {
          transaction_id_transaction_status: {
            transaction_id: cleanTransactionId,
            transaction_status: cleanTransactionStatus,
          },
        },
      });

      const isCaptureResolution =
        cleanTransactionStatus === "capture" &&
        existingEvent?.fraud_status?.toLowerCase() === "challenge" &&
        (cleanFraudStatus?.toLowerCase() === "accept" ||
          cleanFraudStatus?.toLowerCase() === "deny");

      if (existingEvent) {
        if (existingEvent.processing_status === "FAILED") {
          const claimed = await prisma.webhookEvent.updateMany({
            where: {
              id: existingEvent.id,
              processing_status: "FAILED",
            },
            data: {
              processing_status: "RECEIVED",
              fraud_status: cleanFraudStatus || null,
              error_message: null,
              received_at: new Date(),
              raw_payload: JSON.stringify(payload),
            },
          });
          if (claimed.count === 0) {
            return NextResponse.json(
              {
                status: "OK",
                duplicate: true,
                message: "Webhook event already processed (Idempotent OK)",
              },
              { status: 200 }
            );
          }
          webhookEventId = existingEvent.id;
        } else if (isCaptureResolution) {
          const claimed = await prisma.webhookEvent.updateMany({
            where: {
              id: existingEvent.id,
              fraud_status: existingEvent.fraud_status,
            },
            data: {
              processing_status: "RECEIVED",
              fraud_status: cleanFraudStatus || null,
              error_message: null,
              received_at: new Date(),
              raw_payload: JSON.stringify(payload),
            },
          });
          if (claimed.count === 0) {
            return NextResponse.json(
              {
                status: "OK",
                duplicate: true,
                message: "Webhook event already processed (Idempotent OK)",
              },
              { status: 200 }
            );
          }
          webhookEventId = existingEvent.id;
        } else {
          return NextResponse.json(
            {
              status: "OK",
              duplicate: true,
              message: "Webhook event already processed (Idempotent OK)",
            },
            { status: 200 }
          );
        }
      } else {
        try {
          const created = await prisma.webhookEvent.create({
            data: {
              provider: "MIDTRANS",
              order_id: rawOrderId,
              transaction_id: cleanTransactionId,
              transaction_status: cleanTransactionStatus,
              fraud_status: cleanFraudStatus || null,
              payment_type: cleanPaymentType,
              gross_amount: String(gross_amount),
              status_code: rawStatusCode,
              signature_valid: true,
              processing_status: "RECEIVED",
              raw_payload: JSON.stringify(payload),
            },
          });
          webhookEventId = created.id;
        } catch (createErr: unknown) {
          const prismaCode =
            typeof createErr === "object" &&
            createErr !== null &&
            "code" in createErr
              ? (createErr as { code?: string }).code
              : undefined;

          if (prismaCode === "P2002") {
            return NextResponse.json(
              {
                status: "OK",
                duplicate: true,
                message: "Webhook event already processed (Idempotent OK)",
              },
              { status: 200 }
            );
          }
          throw createErr;
        }
      }
    }

    const evaluatedStatus = evaluateMidtransStatus(
      cleanTransactionStatus,
      cleanFraudStatus
    );

    // JALUR A: Transaksi Tagihan Sewa Berkala (Invoice)
    if (rawOrderId.startsWith("INV__") || rawOrderId.startsWith("INV-")) {
      const invoiceKey = rawOrderId.includes("__")
        ? rawOrderId.split("__")[1]
        : rawOrderId;
      const invoice = await prisma.invoice.findFirst({
        where: {
          OR: [
            { id: invoiceKey },
            { invoice_number: invoiceKey },
            { invoice_number: rawOrderId },
          ],
        },
        include: {
          booking: {
            include: { property: true, user: true },
          },
          owner: true,
        },
      });

      if (!invoice) {
        await finalizeWebhookEvent("IGNORED", "Invoice not found");
        return NextResponse.json(
          { status: "OK", message: "Invoice not found or acknowledged" },
          { status: 200 }
        );
      }

      // LAPIS 3: Validasi kecocokan gross_amount dengan total tagihan Invoice di DB
      const expectedInvoiceAmount = calculateExpectedInvoiceGrossAmount(invoice);
      if (
        !isGrossAmountMatch(
          gross_amount as string | number,
          expectedInvoiceAmount
        )
      ) {
        console.warn(
          `[MIDTRANS WEBHOOK SECURITY] Nominal Invoice tidak cocok untuk ${rawOrderId}: expected=${expectedInvoiceAmount}, received=${String(gross_amount)}`
        );
        await finalizeWebhookEvent(
          "FAILED",
          `Gross amount mismatch: expected ${expectedInvoiceAmount}, received ${String(gross_amount)}`
        );
        return NextResponse.json(
          { error: "Gross amount mismatch with invoice total" },
          { status: 422 }
        );
      }

      // LAPIS 4: State-machine guard untuk Invoice
      const invoiceTransition = canInvoiceTransition(
        invoice.status,
        evaluatedStatus
      );
      if (!invoiceTransition.allowed) {
        await finalizeWebhookEvent("IGNORED", invoiceTransition.reason);
        return NextResponse.json(
          { status: "OK", message: invoiceTransition.reason },
          { status: 200 }
        );
      }

      if (evaluatedStatus === "PAID") {
        const paidAt = new Date();
        const invoicePaidApplied = await prisma.$transaction(async (tx) => {
          const updatedInvoice = await tx.invoice.updateMany({
            where: {
              id: invoice.id,
              status: { in: [...INVOICE_PAYABLE_STATUSES] },
            },
            data: {
              status: "PAID",
              paid_at: paidAt,
              payment_method: cleanPaymentType || "MIDTRANS",
              payment_gateway_ref: cleanTransactionId,
            },
          });

          if (updatedInvoice.count === 0) {
            return false;
          }

          if (invoice.owner_id) {
            await enqueueInvoiceToPayoutBatch(
              tx,
              {
                id: invoice.id,
                owner_id: invoice.owner_id,
                amount: invoice.amount,
                platform_fee: invoice.platform_fee,
                net_owner_amount: invoice.net_owner_amount,
              },
              paidAt
            );
          }

          return true;
        });

        if (invoicePaidApplied && invoice.booking?.student_whatsapp) {
          try {
            await sendWhatsAppMessage({
              to: invoice.booking.student_whatsapp,
              message: `[KosPasti] Pembayaran sewa kos bulan ke-${invoice.month_period} untuk ${invoice.booking.property?.name || "Kos"} sebesar Rp ${invoice.total_amount.toLocaleString("id-ID")} telah berhasil diverifikasi. Terima kasih!`,
            });
          } catch (waErr) {
            console.warn("[MIDTRANS WEBHOOK INVOICE WA ERROR]:", waErr);
          }
        }

        await finalizeWebhookEvent("PROCESSED");
        return NextResponse.json(
          { status: "OK", message: "Invoice payment processed successfully" },
          { status: 200 }
        );
      }

      if (evaluatedStatus === "CANCELLED") {
        await prisma.invoice.update({
          where: { id: invoice.id },
          data: { status: "CANCELLED" },
        });
        await finalizeWebhookEvent("PROCESSED");
        return NextResponse.json(
          { status: "OK", message: "Invoice marked as CANCELLED" },
          { status: 200 }
        );
      }

      if (evaluatedStatus === "REFUNDED") {
        await prisma.$transaction(async (tx) => {
          const updated = await tx.invoice.updateMany({
            where: { id: invoice.id, status: "PAID" },
            data: { status: "REFUNDED" },
          });
          if (updated.count > 0) {
            await detachRefundedInvoicePayoutFromBatch(tx, invoice.id);
          }
        });
        await finalizeWebhookEvent("PROCESSED");
        return NextResponse.json(
          { status: "OK", message: "Invoice refund processed successfully" },
          { status: 200 }
        );
      }

      // PARTIAL_REFUNDED atau DISPUTED pada Invoice: catat audit
      console.warn(
        `[MIDTRANS WEBHOOK AUDIT] Invoice ${invoice.id} menerima status ${evaluatedStatus} (${cleanTransactionId || rawOrderId})`
      );
      await finalizeWebhookEvent(
        "PROCESSED",
        `Invoice ${evaluatedStatus} recorded`
      );
      return NextResponse.json(
        {
          status: "OK",
          message: `Invoice status event ${evaluatedStatus} recorded`,
        },
        { status: 200 }
      );
    }

    // JALUR B: Transaksi Pemesanan Kamar (Booking)
    const cleanBookingId = rawOrderId.includes("__")
      ? rawOrderId.split("__")[0]
      : rawOrderId;

    const booking = await prisma.booking.findUnique({
      where: { id: cleanBookingId },
      include: {
        property: {
          include: {
            owner: true,
          },
        },
        room_type: true,
        user: true,
      },
    });

    if (!booking) {
      console.log(
        `[MIDTRANS WEBHOOK] Pesanan dengan ID ${cleanBookingId} (raw: ${rawOrderId}) tidak ditemukan di database. Mengembalikan 200 OK untuk pengujian URL notifikasi Midtrans.`
      );
      await finalizeWebhookEvent(
        "IGNORED",
        "Notification acknowledged (test ping or order not found)"
      );
      return NextResponse.json(
        {
          status: "OK",
          message: "Notification acknowledged (test ping or order not found)",
        },
        { status: 200 }
      );
    }

    // LAPIS 3: Validasi kecocokan gross_amount dengan total tagihan Booking di DB
    const expectedBookingAmount = calculateExpectedBookingGrossAmount(booking);
    if (
      !isGrossAmountMatch(
        gross_amount as string | number,
        expectedBookingAmount
      )
    ) {
      console.warn(
        `[MIDTRANS WEBHOOK SECURITY] Nominal Booking tidak cocok untuk ${booking.id} (${rawOrderId}): expected=${expectedBookingAmount}, received=${String(gross_amount)}`
      );
      await finalizeWebhookEvent(
        "FAILED",
        `Gross amount mismatch: expected ${expectedBookingAmount}, received ${String(gross_amount)}`
      );
      return NextResponse.json(
        { error: "Gross amount mismatch with booking total" },
        { status: 422 }
      );
    }

    // LAPIS 4: State-Machine Guard & Penanganan Status
    const bookingTransition = canBookingTransition(
      booking.status,
      evaluatedStatus
    );
    if (!bookingTransition.allowed) {
      await finalizeWebhookEvent("IGNORED", bookingTransition.reason);
      return NextResponse.json(
        {
          status: "OK",
          message: bookingTransition.reason,
        },
        { status: 200 }
      );
    }

    if (evaluatedStatus === "PAID") {
      const result = await fulfillPaidBooking({
        bookingId: booking.id,
        paymentMethod: cleanPaymentType || "MIDTRANS",
        paymentGatewayRef: cleanTransactionId,
        paidAt: new Date(),
        existingBooking: booking,
      });

      if (!result.success) {
        await finalizeWebhookEvent(
          "FAILED",
          result.message || "Failed to fulfill paid booking"
        );
        return NextResponse.json(
          { error: result.message || "Failed to fulfill paid booking" },
          { status: 500 }
        );
      }

      await finalizeWebhookEvent("PROCESSED");
      return NextResponse.json(
        { status: "OK", message: "Payment processed successfully" },
        { status: 200 }
      );
    }

    if (evaluatedStatus === "CANCELLED") {
      // Cegah order_id percobaan lama membatalkan booking yang sudah memiliki latest_order_id baru
      if (booking.latest_order_id && booking.latest_order_id !== rawOrderId) {
        await finalizeWebhookEvent(
          "IGNORED",
          `Stale order_id ${rawOrderId} ignored (active: ${booking.latest_order_id})`
        );
        return NextResponse.json(
          {
            status: "OK",
            message: "Stale order_id cancellation ignored (Idempotent OK)",
          },
          { status: 200 }
        );
      }

      await prisma.$transaction(async (tx) => {
        const updated = await tx.booking.updateMany({
          where: {
            id: booking.id,
            status: "PENDING",
          },
          data: {
            status: "CANCELLED",
            cancellation_reason: `Midtrans payment ${cleanTransactionStatus}`,
          },
        });

        if (updated.count > 0) {
          // Kembalikan kuota kamar HANYA untuk booking awal (bukan perpanjangan)
          if (!booking.is_renewal) {
            if (booking.property_id) {
              await tx.property.update({
                where: { id: booking.property_id },
                data: {
                  available_rooms: {
                    increment: 1,
                  },
                },
              });
            }

            if (booking.room_type_id) {
              await tx.roomType.update({
                where: { id: booking.room_type_id },
                data: {
                  available_rooms: {
                    increment: 1,
                  },
                },
              });
            }
          }

          await tx.magicLink.updateMany({
            where: {
              booking_id: booking.id,
              is_used: false,
            },
            data: {
              is_used: true,
            },
          });
        }
      });

      await finalizeWebhookEvent("PROCESSED");
      return NextResponse.json(
        {
          status: "OK",
          message: "Booking marked as CANCELLED and room inventory restored",
        },
        { status: 200 }
      );
    }

    if (evaluatedStatus === "REFUNDED") {
      const refundEntry = `[Midtrans Webhook] Full refund (${cleanTransactionId || rawOrderId})`;
      const shouldRestoreInventory =
        RESERVED_BOOKING_STATUSES.includes(booking.status) &&
        !booking.is_renewal;

      const refundApplied = await prisma.$transaction(async (tx) => {
        const updated = await tx.booking.updateMany({
          where: {
            id: booking.id,
            status: booking.status,
          },
          data: {
            status: "REFUNDED",
            refunded_at: new Date(),
            refund_note: appendAuditNote(booking.refund_note, refundEntry),
          },
        });

        if (updated.count === 0) {
          return false;
        }

        if (shouldRestoreInventory) {
          if (booking.property_id) {
            await tx.property.update({
              where: { id: booking.property_id },
              data: { available_rooms: { increment: 1 } },
            });
          }

          if (booking.room_type_id) {
            await tx.roomType.update({
              where: { id: booking.room_type_id },
              data: { available_rooms: { increment: 1 } },
            });
          }

          if (booking.room_unit_id) {
            await tx.roomUnit.update({
              where: { id: booking.room_unit_id },
              data: { status: "VACANT" },
            });
          }
        }

        await tx.payout.updateMany({
          where: {
            booking_id: booking.id,
            status: "PAYOUT_PENDING",
          },
          data: {
            status: "PAYOUT_FAILED",
            notes:
              "Dibatalkan otomatis karena transaksi di-refund melalui Midtrans.",
          },
        });

        await tx.magicLink.updateMany({
          where: {
            booking_id: booking.id,
            is_used: false,
          },
          data: {
            is_used: true,
          },
        });

        return true;
      });

      if (refundApplied) {
        const propertyName = booking.property?.name || "Kos";
        await Promise.allSettled([
          booking.user_id
            ? createInAppNotification({
                userId: booking.user_id,
                title: "Pengembalian Dana (Refund) Diproses",
                message: `Pembayaran untuk pesanan di ${propertyName} telah di-refund melalui Midtrans.`,
                type: "BOOKING_STATUS",
                link: `/receipt/${booking.id}`,
              })
            : Promise.resolve(null),
          booking.property?.owner?.id
            ? createInAppNotification({
                ownerId: booking.property.owner.id,
                title: "Pesanan Dibatalkan / Refund",
                message: `Pembayaran pesanan ${booking.student_name} di ${propertyName} di-refund melalui Midtrans dan pencairan terkait dibatalkan.`,
                type: "BOOKING_STATUS",
                link: "/partner/dashboard/bookings",
              })
            : Promise.resolve(null),
        ]);
      }

      await finalizeWebhookEvent("PROCESSED");
      return NextResponse.json(
        { status: "OK", message: "Booking refund processed successfully" },
        { status: 200 }
      );
    }

    if (evaluatedStatus === "PARTIAL_REFUNDED") {
      const parsedRefundAmount =
        refund_amount !== undefined &&
        refund_amount !== null &&
        Number.isFinite(Number(refund_amount))
          ? ` Rp ${Number(refund_amount).toLocaleString("id-ID")}`
          : "";
      const partialEntry = `[Midtrans Webhook] Partial refund${parsedRefundAmount} (${cleanTransactionId || rawOrderId})`;

      await prisma.$transaction(async (tx) => {
        await tx.booking.update({
          where: { id: booking.id },
          data: {
            refund_note: appendAuditNote(booking.refund_note, partialEntry),
          },
        });

        await tx.payout.updateMany({
          where: {
            booking_id: booking.id,
            status: "PAYOUT_PENDING",
          },
          data: {
            notes: `Perlu tinjauan admin: terjadi partial refund${parsedRefundAmount} di Midtrans.`,
          },
        });
      });

      if (booking.user_id) {
        await Promise.allSettled([
          createInAppNotification({
            userId: booking.user_id,
            title: "Refund Parsial Tercatat",
            message: `Pengembalian dana sebagian${parsedRefundAmount} untuk pesanan di ${booking.property?.name || "Kos"} telah tercatat oleh sistem.`,
            type: "BOOKING_STATUS",
            link: `/receipt/${booking.id}`,
          }),
        ]);
      }

      await finalizeWebhookEvent("PROCESSED");
      return NextResponse.json(
        { status: "OK", message: "Partial refund recorded successfully" },
        { status: 200 }
      );
    }

    if (evaluatedStatus === "DISPUTED") {
      const disputeEntry = `[Midtrans Webhook] ${cleanTransactionStatus} (${cleanTransactionId || rawOrderId})`;

      await prisma.$transaction(async (tx) => {
        await tx.booking.update({
          where: { id: booking.id },
          data: {
            status: "DISPUTED",
            refund_note: appendAuditNote(booking.refund_note, disputeEntry),
          },
        });

        await tx.payout.updateMany({
          where: {
            booking_id: booking.id,
            status: "PAYOUT_PENDING",
          },
          data: {
            status: "PAYOUT_FAILED",
            notes: "Ditahan otomatis karena chargeback Midtrans.",
          },
        });
      });

      await Promise.allSettled([
        booking.property?.owner?.id
          ? createInAppNotification({
              ownerId: booking.property.owner.id,
              title: "Sanggahan Pembayaran (Chargeback)",
              message: `Transaksi pesanan ${booking.student_name} di ${booking.property?.name || "Kos"} mengalami chargeback di gateway pembayaran. Pencairan dana ditahan sementara.`,
              type: "BOOKING_STATUS",
              link: "/partner/dashboard/bookings",
            })
          : Promise.resolve(null),
      ]);

      await finalizeWebhookEvent("PROCESSED");
      return NextResponse.json(
        {
          status: "OK",
          message: "Chargeback dispute recorded and pending payout held",
        },
        { status: 200 }
      );
    }
  } catch (error) {
    console.error("[MIDTRANS WEBHOOK ERROR] Terjadi kegagalan pemrosesan:", error);
    await finalizeWebhookEvent("FAILED", "Internal processing error");
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}

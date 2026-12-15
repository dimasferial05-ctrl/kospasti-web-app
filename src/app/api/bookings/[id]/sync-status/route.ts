import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { prisma } from "@/lib/prisma";
import { verifyUserToken, verifyOwnerToken } from "@/lib/auth";
import { isValidAdminRequest } from "@/lib/admin-auth";
import {
  evaluateMidtransStatus,
  getMidtransTransactionStatus,
} from "@/lib/midtrans";
import {
  calculateExpectedBookingGrossAmount,
  isGrossAmountMatch,
} from "@/lib/midtrans-webhook";
import { fulfillPaidBooking } from "@/lib/payment-fulfillment";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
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
        "[MIDTRANS SYNC STATUS] Gagal memperbarui status audit WebhookEvent:",
        auditErr
      );
    }
  };

  try {
    const resolvedParams = await params;
    const id = resolvedParams?.id;

    if (!id || typeof id !== "string" || !id.trim()) {
      return NextResponse.json(
        {
          success: false,
          error: "ID booking diperlukan",
        },
        { status: 400 }
      );
    }

    const cleanId = id.trim();

    // 1. Verifikasi autentikasi pemanggil (User, Partner, atau Admin)
    const cookieStore = await cookies();
    const userToken = cookieStore.get("user_token")?.value;
    const partnerToken =
      cookieStore.get("partner_token")?.value ||
      cookieStore.get("owner_token")?.value;

    const isAdmin = isValidAdminRequest(request);
    const userPayload = userToken ? await verifyUserToken(userToken) : null;
    const ownerPayload = partnerToken
      ? await verifyOwnerToken(partnerToken)
      : null;

    if (!isAdmin && !userPayload && !ownerPayload) {
      return NextResponse.json(
        {
          success: false,
          error:
            "Unauthorized: Anda harus login terlebih dahulu untuk menyinkronkan status pesanan.",
        },
        { status: 401 }
      );
    }

    // 2. Ambil data booking beserta relasi terkait
    const booking = await prisma.booking.findUnique({
      where: { id: cleanId },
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
      return NextResponse.json(
        {
          success: false,
          error: "Booking tidak ditemukan",
        },
        { status: 404 }
      );
    }

    // 3. Evaluasi Otorisasi Anti-IDOR
    let isAuthorized = false;
    if (isAdmin) {
      isAuthorized = true;
    } else if (
      userPayload &&
      Boolean(booking.user_id) &&
      booking.user_id === userPayload.userId
    ) {
      isAuthorized = true;
    } else if (
      ownerPayload &&
      booking.property?.owner_id === ownerPayload.ownerId
    ) {
      isAuthorized = true;
    }

    if (!isAuthorized) {
      return NextResponse.json(
        {
          success: false,
          error:
            "Akses ditolak: Anda tidak memiliki izin untuk menyinkronkan pesanan ini.",
        },
        { status: 403 }
      );
    }

    // 4. Short-circuit jika status lokal bukan lagi PENDING
    if (booking.status !== "PENDING") {
      return NextResponse.json(
        {
          success: true,
          synced: false,
          message: "Status pesanan sudah diperbarui sebelumnya.",
          data: {
            bookingId: booking.id,
            status: booking.status,
            latestOrderId: booking.latest_order_id,
            midtransStatus: null,
            paymentMethod: booking.payment_method,
            paidAt: booking.paid_at,
          },
        },
        { status: 200 }
      );
    }

    // 5. Short-circuit jika belum pernah ada sesi Snap (latest_order_id null)
    if (!booking.latest_order_id) {
      return NextResponse.json(
        {
          success: true,
          synced: false,
          message: "Belum ada transaksi pembayaran yang dimulai di Midtrans.",
          data: {
            bookingId: booking.id,
            status: booking.status,
            latestOrderId: null,
            midtransStatus: null,
            paymentMethod: booking.payment_method,
            paidAt: booking.paid_at,
          },
        },
        { status: 200 }
      );
    }

    // 6. Active Status Inquiry ke Midtrans Core API
    const midtransRes = await getMidtransTransactionStatus(
      booking.latest_order_id
    );

    if (!midtransRes.found) {
      return NextResponse.json(
        {
          success: true,
          synced: false,
          message: "Transaksi belum dibayar di Midtrans.",
          data: {
            bookingId: booking.id,
            status: booking.status,
            latestOrderId: booking.latest_order_id,
            midtransStatus: "not_found",
            paymentMethod: booking.payment_method,
            paidAt: booking.paid_at,
          },
        },
        { status: 200 }
      );
    }

    // 7. Validasi keamanan nominal gross_amount terhadap tagihan DB
    const expectedAmount = calculateExpectedBookingGrossAmount(booking);
    if (
      midtransRes.grossAmount !== null &&
      !isGrossAmountMatch(midtransRes.grossAmount, expectedAmount)
    ) {
      console.warn(
        `[MIDTRANS SYNC SECURITY] Nominal tidak cocok untuk ${booking.id} (${booking.latest_order_id}): expected=${expectedAmount}, received=${String(midtransRes.grossAmount)}`
      );
      return NextResponse.json(
        {
          success: false,
          error:
            "Nominal transaksi dari gateway tidak sesuai dengan tagihan pesanan.",
        },
        { status: 422 }
      );
    }

    const evaluatedStatus = evaluateMidtransStatus(
      midtransRes.transactionStatus || "",
      midtransRes.fraudStatus
    );

    // 8. Jika lunas di Midtrans (settlement / capture+accept) -> proses idempoten
    if (evaluatedStatus === "PAID") {
      const cleanTransactionId = midtransRes.transactionId;
      const cleanTransactionStatus = midtransRes.transactionStatus || "settlement";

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
          midtransRes.fraudStatus?.toLowerCase() === "accept";

        if (existingEvent) {
          if (existingEvent.processing_status === "FAILED") {
            const claimed = await prisma.webhookEvent.updateMany({
              where: {
                id: existingEvent.id,
                processing_status: "FAILED",
              },
              data: {
                processing_status: "RECEIVED",
                fraud_status: midtransRes.fraudStatus || null,
                error_message: null,
                received_at: new Date(),
                raw_payload: JSON.stringify(midtransRes.raw),
              },
            });
            if (claimed.count === 0) {
              const latestBooking = await prisma.booking.findUnique({
                where: { id: booking.id },
              });
              return NextResponse.json(
                {
                  success: true,
                  synced: false,
                  message: "Status pesanan sedang atau sudah disinkronkan.",
                  data: {
                    bookingId: booking.id,
                    status: latestBooking?.status || booking.status,
                    latestOrderId: booking.latest_order_id,
                    midtransStatus: cleanTransactionStatus,
                    paymentMethod:
                      latestBooking?.payment_method || booking.payment_method,
                    paidAt: latestBooking?.paid_at || booking.paid_at,
                  },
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
                fraud_status: midtransRes.fraudStatus || null,
                error_message: null,
                received_at: new Date(),
                raw_payload: JSON.stringify(midtransRes.raw),
              },
            });
            if (claimed.count === 0) {
              const latestBooking = await prisma.booking.findUnique({
                where: { id: booking.id },
              });
              return NextResponse.json(
                {
                  success: true,
                  synced: false,
                  message: "Status pesanan sedang atau sudah disinkronkan.",
                  data: {
                    bookingId: booking.id,
                    status: latestBooking?.status || booking.status,
                    latestOrderId: booking.latest_order_id,
                    midtransStatus: cleanTransactionStatus,
                    paymentMethod:
                      latestBooking?.payment_method || booking.payment_method,
                    paidAt: latestBooking?.paid_at || booking.paid_at,
                  },
                },
                { status: 200 }
              );
            }
            webhookEventId = existingEvent.id;
          } else {
            // Sudah diproses atau sedang diproses oleh webhook
            const latestBooking = await prisma.booking.findUnique({
              where: { id: booking.id },
            });
            return NextResponse.json(
              {
                success: true,
                synced: false,
                message: "Status pesanan sudah diproses melalui notifikasi gateway.",
                data: {
                  bookingId: booking.id,
                  status: latestBooking?.status || booking.status,
                  latestOrderId: booking.latest_order_id,
                  midtransStatus: cleanTransactionStatus,
                  paymentMethod:
                    latestBooking?.payment_method || booking.payment_method,
                  paidAt: latestBooking?.paid_at || booking.paid_at,
                },
              },
              { status: 200 }
            );
          }
        } else {
          try {
            const created = await prisma.webhookEvent.create({
              data: {
                provider: "MIDTRANS_SYNC",
                order_id: booking.latest_order_id,
                transaction_id: cleanTransactionId,
                transaction_status: cleanTransactionStatus,
                fraud_status: midtransRes.fraudStatus || null,
                payment_type: midtransRes.paymentType,
                gross_amount:
                  midtransRes.grossAmount !== null
                    ? String(midtransRes.grossAmount)
                    : null,
                status_code: midtransRes.statusCode,
                signature_valid: true,
                processing_status: "RECEIVED",
                raw_payload: JSON.stringify(midtransRes.raw),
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
              const latestBooking = await prisma.booking.findUnique({
                where: { id: booking.id },
              });
              return NextResponse.json(
                {
                  success: true,
                  synced: false,
                  message: "Status pesanan sudah disinkronkan secara bersamaan.",
                  data: {
                    bookingId: booking.id,
                    status: latestBooking?.status || booking.status,
                    latestOrderId: booking.latest_order_id,
                    midtransStatus: cleanTransactionStatus,
                    paymentMethod:
                      latestBooking?.payment_method || booking.payment_method,
                    paidAt: latestBooking?.paid_at || booking.paid_at,
                  },
                },
                { status: 200 }
              );
            }
            throw createErr;
          }
        }
      }

      const parsedPaidAt =
        midtransRes.settlementTime &&
        !isNaN(new Date(midtransRes.settlementTime).getTime())
          ? new Date(midtransRes.settlementTime)
          : new Date();

      const fulfillmentResult = await fulfillPaidBooking({
        bookingId: booking.id,
        paymentMethod: midtransRes.paymentType || "MIDTRANS",
        paymentGatewayRef: cleanTransactionId,
        paidAt: parsedPaidAt,
        existingBooking: booking,
      });

      if (!fulfillmentResult.success) {
        await finalizeWebhookEvent(
          "FAILED",
          fulfillmentResult.message || "Gagal memproses pelunasan pesanan"
        );
        return NextResponse.json(
          {
            success: false,
            error: "Gagal memproses pelunasan pesanan.",
          },
          { status: 500 }
        );
      }

      await finalizeWebhookEvent("PROCESSED");
      return NextResponse.json(
        {
          success: true,
          synced: !fulfillmentResult.alreadyPaid,
          message: "Pembayaran berhasil disinkronkan dan diverifikasi lunas.",
          data: {
            bookingId: booking.id,
            status: "PAID",
            latestOrderId: booking.latest_order_id,
            midtransStatus: cleanTransactionStatus,
            paymentMethod: midtransRes.paymentType || "MIDTRANS",
            paidAt: parsedPaidAt.toISOString(),
          },
        },
        { status: 200 }
      );
    }

    // 9. Jika transaksi kedaluwarsa / dibatalkan di Midtrans -> batalkan & pulihkan stok
    if (evaluatedStatus === "CANCELLED") {
      const cancelCount = await prisma.$transaction(async (tx) => {
        const updated = await tx.booking.updateMany({
          where: {
            id: booking.id,
            status: "PENDING",
          },
          data: {
            status: "CANCELLED",
            cancellation_reason: `Midtrans payment ${midtransRes.transactionStatus} (synced)`,
          },
        });

        if (updated.count > 0) {
          if (!booking.is_renewal) {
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
          }

          await tx.magicLink.updateMany({
            where: {
              booking_id: booking.id,
              is_used: false,
            },
            data: { is_used: true },
          });
        }

        return updated.count;
      });

      return NextResponse.json(
        {
          success: true,
          synced: cancelCount > 0,
          message: "Transaksi kedaluwarsa atau dibatalkan di Midtrans.",
          data: {
            bookingId: booking.id,
            status: "CANCELLED",
            latestOrderId: booking.latest_order_id,
            midtransStatus: midtransRes.transactionStatus,
            paymentMethod: booking.payment_method,
            paidAt: booking.paid_at,
          },
        },
        { status: 200 }
      );
    }

    // 10. Status masih PENDING / menunggu penyelesaian di Midtrans
    return NextResponse.json(
      {
        success: true,
        synced: false,
        message:
          "Pembayaran belum selesai atau masih menunggu konfirmasi di Midtrans.",
        data: {
          bookingId: booking.id,
          status: booking.status,
          latestOrderId: booking.latest_order_id,
          midtransStatus: midtransRes.transactionStatus || "pending",
          paymentMethod: booking.payment_method,
          paidAt: booking.paid_at,
        },
      },
      { status: 200 }
    );
  } catch (error: unknown) {
    console.error("[MIDTRANS SYNC STATUS ERROR]:", error);
    await finalizeWebhookEvent("FAILED", "Internal sync error");

    const rawMessage = error instanceof Error ? error.message : "";
    const errorName = error instanceof Error ? error.name : "";
    const isGatewayError =
      rawMessage.startsWith("Midtrans Status API Error") ||
      rawMessage.startsWith("Konfigurasi Midtrans") ||
      rawMessage.startsWith("MIDTRANS_SERVER_KEY") ||
      errorName === "TimeoutError" ||
      errorName === "AbortError" ||
      error instanceof TypeError;

    if (isGatewayError) {
      return NextResponse.json(
        {
          success: false,
          error:
            "Gagal menghubungi gateway pembayaran Midtrans. Silakan coba beberapa saat lagi.",
        },
        { status: 502 }
      );
    }

    return NextResponse.json(
      {
        success: false,
        error: "Gagal menyinkronkan status pembayaran.",
      },
      { status: 500 }
    );
  }
}

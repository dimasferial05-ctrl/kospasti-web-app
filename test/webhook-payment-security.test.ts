import { describe, it, expect, vi, beforeEach } from "vitest";
import crypto from "crypto";
import { POST as handleWebhook } from "@/app/api/webhooks/payment/route";
import {
  evaluateMidtransStatus,
  SERVICE_FEE,
  verifyMidtransSignature,
} from "@/lib/midtrans";
import { fulfillPaidBooking } from "@/lib/payment-fulfillment";
import { prisma } from "@/lib/prisma";
import * as whatsappLib from "@/lib/whatsapp";
import * as notificationsLib from "@/lib/notifications";

vi.mock("@/lib/whatsapp", () => ({
  sendWhatsAppMessage: vi.fn().mockResolvedValue({ success: true }),
}));

vi.mock("@/lib/email", () => ({
  sendBookingReceiptEmail: vi.fn().mockResolvedValue({ success: true }),
}));

vi.mock("@/lib/notifications", () => ({
  createInAppNotification: vi.fn().mockResolvedValue({ id: "mock-notif-1" }),
}));

function signMidtrans(
  orderId: string,
  statusCode: string,
  grossAmount: string,
  serverKey: string
): string {
  return crypto
    .createHash("sha512")
    .update(`${orderId}${statusCode}${grossAmount}${serverKey}`)
    .digest("hex");
}

function makeWebhookRequest(payload: Record<string, unknown>): Request {
  return new Request("http://localhost:3000/api/webhooks/payment", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

describe("Keamanan Webhook Midtrans 4 Lapis & Penanganan Refund/Dispute (PAY-06)", () => {
  const mockServerKey = "SB-Mid-server-pay06-test-key";

  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.MIDTRANS_SERVER_KEY = mockServerKey;
    process.env.MIDTRANS_IS_PRODUCTION = "false";
    delete process.env.MIDTRANS_SIGNATURE_KEY;

    vi.spyOn(prisma.webhookEvent, "findUnique").mockResolvedValue(null);
    vi.spyOn(prisma.webhookEvent, "create").mockResolvedValue({
      id: "evt-default-1",
    } as never);
    vi.spyOn(prisma.webhookEvent, "update").mockResolvedValue({
      id: "evt-default-1",
    } as never);
    vi.spyOn(whatsappLib, "sendWhatsAppMessage").mockResolvedValue({
      success: true,
    } as never);
    vi.spyOn(notificationsLib, "createInAppNotification").mockResolvedValue({
      id: "notif-1",
    } as never);
  });

  describe("1. Lapis 1: Verifikasi Signature SHA-512 & timingSafeEqual", () => {
    it("menolak signature_key salah dengan HTTP 401 tanpa menulis WebhookEvent maupun query Booking", async () => {
      const findEventSpy = vi.spyOn(prisma.webhookEvent, "findUnique");
      const createEventSpy = vi.spyOn(prisma.webhookEvent, "create");
      const findBookingSpy = vi.spyOn(prisma.booking, "findUnique");

      const res = await handleWebhook(
        makeWebhookRequest({
          order_id: "bkg-1__abc",
          status_code: "200",
          gross_amount: "1005000.00",
          signature_key: "tampered-invalid-signature",
          transaction_status: "settlement",
          transaction_id: "trx-401",
        })
      );
      const data = await res.json();

      expect(res.status).toBe(401);
      expect(data.error).toBe("Invalid signature key");
      expect(findEventSpy).not.toHaveBeenCalled();
      expect(createEventSpy).not.toHaveBeenCalled();
      expect(findBookingSpy).not.toHaveBeenCalled();
    });

    it("menolak signature dengan karakter multi-byte UTF-8 yang panjang char sama tanpa crash", () => {
      const valid = signMidtrans("bkg-1", "200", "505000", mockServerKey);
      // 128 karakter tetapi mengandung multi-byte UTF-8 sehingga byte length != 128
      const multiByte = "é" + valid.slice(1);
      expect(multiByte.length).toBe(valid.length);
      expect(
        verifyMidtransSignature("bkg-1", "200", "505000", multiByte)
      ).toBe(false);
    });
  });

  describe("2. Lapis 2: Idempotency & Deduplikasi WebhookEvent", () => {
    it("mengembalikan 200 OK langsung jika (transaction_id, transaction_status) sudah berstatus PROCESSED", async () => {
      vi.spyOn(prisma.webhookEvent, "findUnique").mockResolvedValueOnce({
        id: "evt-already-processed",
        transaction_id: "trx-dup-1",
        transaction_status: "settlement",
        processing_status: "PROCESSED",
      } as never);

      const bookingFindSpy = vi.spyOn(prisma.booking, "findUnique");
      const waSpy = vi.spyOn(whatsappLib, "sendWhatsAppMessage");

      const sig = signMidtrans("bkg-1__xyz", "200", "1005000.00", mockServerKey);
      const res = await handleWebhook(
        makeWebhookRequest({
          order_id: "bkg-1__xyz",
          status_code: "200",
          gross_amount: "1005000.00",
          signature_key: sig,
          transaction_status: "settlement",
          transaction_id: "trx-dup-1",
        })
      );
      const data = await res.json();

      expect(res.status).toBe(200);
      expect(data.status).toBe("OK");
      expect(data.duplicate).toBe(true);
      expect(bookingFindSpy).not.toHaveBeenCalled();
      expect(waSpy).not.toHaveBeenCalled();
    });

    it("menangani race condition P2002 saat dua webhook paralel tiba bersamaan dengan 200 OK", async () => {
      vi.spyOn(prisma.webhookEvent, "findUnique").mockResolvedValueOnce(null);
      vi.spyOn(prisma.webhookEvent, "create").mockRejectedValueOnce(
        Object.assign(new Error("Unique constraint failed"), { code: "P2002" })
      );
      const bookingFindSpy = vi.spyOn(prisma.booking, "findUnique");

      const sig = signMidtrans("bkg-race__1", "200", "1005000", mockServerKey);
      const res = await handleWebhook(
        makeWebhookRequest({
          order_id: "bkg-race__1",
          status_code: "200",
          gross_amount: "1005000",
          signature_key: sig,
          transaction_status: "settlement",
          transaction_id: "trx-race-1",
        })
      );
      const data = await res.json();

      expect(res.status).toBe(200);
      expect(data.duplicate).toBe(true);
      expect(bookingFindSpy).not.toHaveBeenCalled();
    });

    it("mengizinkan retry jika WebhookEvent sebelumnya berstatus FAILED melalui klaim atomik updateMany", async () => {
      vi.spyOn(prisma.webhookEvent, "findUnique").mockResolvedValueOnce({
        id: "evt-failed-1",
        transaction_id: "trx-retry-1",
        transaction_status: "settlement",
        processing_status: "FAILED",
      } as never);
      const updateManyEventSpy = vi
        .spyOn(prisma.webhookEvent, "updateMany")
        .mockResolvedValueOnce({ count: 1 } as never);
      vi.spyOn(prisma.booking, "findUnique").mockResolvedValueOnce(null);

      const sig = signMidtrans("bkg-retry__1", "200", "1005000", mockServerKey);
      const res = await handleWebhook(
        makeWebhookRequest({
          order_id: "bkg-retry__1",
          status_code: "200",
          gross_amount: "1005000",
          signature_key: sig,
          transaction_status: "settlement",
          transaction_id: "trx-retry-1",
        })
      );

      expect(res.status).toBe(200);
      expect(updateManyEventSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "evt-failed-1", processing_status: "FAILED" },
          data: expect.objectContaining({ processing_status: "RECEIVED" }),
        })
      );
    });

    it("mengembalikan 200 OK duplicate jika klaim retry FAILED kalah race condition (count = 0)", async () => {
      vi.spyOn(prisma.webhookEvent, "findUnique").mockResolvedValueOnce({
        id: "evt-failed-race",
        transaction_id: "trx-retry-race",
        transaction_status: "settlement",
        processing_status: "FAILED",
      } as never);
      vi.spyOn(prisma.webhookEvent, "updateMany").mockResolvedValueOnce({
        count: 0,
      } as never);
      const bookingFindSpy = vi.spyOn(prisma.booking, "findUnique");

      const sig = signMidtrans("bkg-retry__race", "200", "1005000", mockServerKey);
      const res = await handleWebhook(
        makeWebhookRequest({
          order_id: "bkg-retry__race",
          status_code: "200",
          gross_amount: "1005000",
          signature_key: sig,
          transaction_status: "settlement",
          transaction_id: "trx-retry-race",
        })
      );
      const data = await res.json();

      expect(res.status).toBe(200);
      expect(data.duplicate).toBe(true);
      expect(bookingFindSpy).not.toHaveBeenCalled();
    });

    it("mengizinkan transisi capture dari fraud_status challenge ke accept", async () => {
      vi.spyOn(prisma.webhookEvent, "findUnique").mockResolvedValueOnce({
        id: "evt-cap-1",
        transaction_id: "trx-cap-1",
        transaction_status: "capture",
        fraud_status: "challenge",
        processing_status: "IGNORED",
      } as never);
      const updateManyEventSpy = vi
        .spyOn(prisma.webhookEvent, "updateMany")
        .mockResolvedValueOnce({ count: 1 } as never);
      vi.spyOn(prisma.booking, "findUnique").mockResolvedValueOnce(null);

      const sig = signMidtrans("bkg-cap__1", "200", "1005000", mockServerKey);
      const res = await handleWebhook(
        makeWebhookRequest({
          order_id: "bkg-cap__1",
          status_code: "200",
          gross_amount: "1005000",
          signature_key: sig,
          transaction_status: "capture",
          fraud_status: "accept",
          transaction_id: "trx-cap-1",
        })
      );

      expect(res.status).toBe(200);
      expect(updateManyEventSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "evt-cap-1", fraud_status: "challenge" },
          data: expect.objectContaining({
            processing_status: "RECEIVED",
            fraud_status: "accept",
          }),
        })
      );
    });
  });

  describe("3. Lapis 3: Validasi Kecocokan gross_amount (HTTP 422)", () => {
    it("menolak HTTP 422 jika gross_amount Booking dimodifikasi lebih kecil dari tagihan DB", async () => {
      vi.spyOn(prisma.booking, "findUnique").mockResolvedValueOnce({
        id: "bkg-tamper-1",
        status: "PENDING",
        amount: 1000000,
        service_fee: SERVICE_FEE,
        security_deposit: 200000, // Total seharusnya 1.205.000
      } as never);

      const txSpy = vi.spyOn(prisma, "$transaction");
      const updateEventSpy = vi.spyOn(prisma.webhookEvent, "update");

      const sig = signMidtrans(
        "bkg-tamper-1__abc",
        "200",
        "1005000.00", // Kurang Rp 200.000 deposit!
        mockServerKey
      );

      const res = await handleWebhook(
        makeWebhookRequest({
          order_id: "bkg-tamper-1__abc",
          status_code: "200",
          gross_amount: "1005000.00",
          signature_key: sig,
          transaction_status: "settlement",
          transaction_id: "trx-tamper-1",
        })
      );
      const data = await res.json();

      expect(res.status).toBe(422);
      expect(data.error).toContain("Gross amount mismatch");
      expect(txSpy).not.toHaveBeenCalled();
      expect(updateEventSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            processing_status: "FAILED",
          }),
        })
      );
    });

    it("menolak HTTP 422 jika gross_amount Invoice tidak cocok dengan invoice.total_amount", async () => {
      vi.spyOn(prisma.invoice, "findFirst").mockResolvedValueOnce({
        id: "inv-tamper-1",
        invoice_number: "INV-202612-ABC",
        status: "PENDING",
        total_amount: 855000,
      } as never);

      const invoiceUpdateSpy = vi.spyOn(prisma.invoice, "update");
      const sig = signMidtrans("INV__inv-tamper-1", "200", "10000.00", mockServerKey);

      const res = await handleWebhook(
        makeWebhookRequest({
          order_id: "INV__inv-tamper-1",
          status_code: "200",
          gross_amount: "10000.00",
          signature_key: sig,
          transaction_status: "settlement",
          transaction_id: "trx-inv-tamper-1",
        })
      );

      expect(res.status).toBe(422);
      expect(invoiceUpdateSpy).not.toHaveBeenCalled();
    });
  });

  describe("4. Lapis 4: State-Machine Guard, Stale Order & Refund/Chargeback", () => {
    it.each([
      "APPROVED",
      "ACCEPTED",
      "COMPLETED",
      "PAYOUT_PENDING",
      "PAYOUT_PAID",
      "DISPUTED",
      "REFUNDED",
      "REJECTED",
    ])(
      "tidak menimpa mundur booking berstatus %s ketika menerima webhook settlement",
      async (currentStatus) => {
        vi.spyOn(prisma.booking, "findUnique").mockResolvedValueOnce({
          id: "bkg-guard-1",
          status: currentStatus,
          amount: 1000000,
          service_fee: SERVICE_FEE,
          security_deposit: 0,
        } as never);

        const txSpy = vi.spyOn(prisma, "$transaction");
        const updateEventSpy = vi.spyOn(prisma.webhookEvent, "update");

        const sig = signMidtrans("bkg-guard-1__1", "200", "1005000.00", mockServerKey);
        const res = await handleWebhook(
          makeWebhookRequest({
            order_id: "bkg-guard-1__1",
            status_code: "200",
            gross_amount: "1005000.00",
            signature_key: sig,
            transaction_status: "settlement",
            transaction_id: `trx-guard-${currentStatus}`,
          })
        );

        expect(res.status).toBe(200);
        expect(txSpy).not.toHaveBeenCalled();
        expect(updateEventSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              processing_status: "IGNORED",
            }),
          })
        );
      }
    );

    it("mengabaikan webhook expire dari order_id lama jika latest_order_id booking sudah diperbarui", async () => {
      vi.spyOn(prisma.booking, "findUnique").mockResolvedValueOnce({
        id: "bkg-stale-1",
        status: "PENDING",
        latest_order_id: "bkg-stale-1__baru",
        amount: 1000000,
        service_fee: SERVICE_FEE,
        security_deposit: 0,
      } as never);

      const txSpy = vi.spyOn(prisma, "$transaction");
      const sig = signMidtrans("bkg-stale-1__lama", "202", "1005000.00", mockServerKey);

      const res = await handleWebhook(
        makeWebhookRequest({
          order_id: "bkg-stale-1__lama",
          status_code: "202",
          gross_amount: "1005000.00",
          signature_key: sig,
          transaction_status: "expire",
          transaction_id: "trx-stale-1",
        })
      );
      const data = await res.json();

      expect(res.status).toBe(200);
      expect(data.message).toContain("Stale order_id");
      expect(txSpy).not.toHaveBeenCalled();
    });

    it("memproses webhook refund penuh: ubah ke REFUNDED, pulihkan stok & unit, serta batalkan PAYOUT_PENDING", async () => {
      vi.spyOn(prisma.booking, "findUnique").mockResolvedValueOnce({
        id: "bkg-refund-1",
        status: "APPROVED",
        is_renewal: false,
        amount: 1000000,
        service_fee: SERVICE_FEE,
        security_deposit: 0,
        property_id: "prop-1",
        room_type_id: "rt-1",
        room_unit_id: "unit-101",
        user_id: "user-1",
        student_name: "Siti",
        refund_note: null,
        property: {
          name: "Kos Mawar",
          owner: { id: "owner-1" },
        },
      } as never);

      const bookingUpdateManySpy = vi.fn().mockResolvedValue({ count: 1 });
      const propUpdateSpy = vi.fn().mockResolvedValue({});
      const rtUpdateSpy = vi.fn().mockResolvedValue({});
      const unitUpdateSpy = vi.fn().mockResolvedValue({});
      const payoutUpdateManySpy = vi.fn().mockResolvedValue({ count: 1 });
      const magicLinkUpdateManySpy = vi.fn().mockResolvedValue({ count: 0 });

      vi.spyOn(prisma, "$transaction").mockImplementationOnce(
        (async (cb: (tx: Record<string, unknown>) => Promise<unknown>) => {
          return cb({
            booking: { updateMany: bookingUpdateManySpy },
            property: { update: propUpdateSpy },
            roomType: { update: rtUpdateSpy },
            roomUnit: { update: unitUpdateSpy },
            payout: { updateMany: payoutUpdateManySpy },
            magicLink: { updateMany: magicLinkUpdateManySpy },
          });
        }) as never
      );

      const sig = signMidtrans("bkg-refund-1__1", "200", "1005000.00", mockServerKey);
      const res = await handleWebhook(
        makeWebhookRequest({
          order_id: "bkg-refund-1__1",
          status_code: "200",
          gross_amount: "1005000.00",
          signature_key: sig,
          transaction_status: "refund",
          transaction_id: "trx-refund-1",
        })
      );

      expect(res.status).toBe(200);
      expect(bookingUpdateManySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "bkg-refund-1", status: "APPROVED" },
          data: expect.objectContaining({
            status: "REFUNDED",
            refund_note: expect.stringContaining("Full refund"),
          }),
        })
      );
      expect(propUpdateSpy).toHaveBeenCalledWith({
        where: { id: "prop-1" },
        data: { available_rooms: { increment: 1 } },
      });
      expect(rtUpdateSpy).toHaveBeenCalledWith({
        where: { id: "rt-1" },
        data: { available_rooms: { increment: 1 } },
      });
      expect(unitUpdateSpy).toHaveBeenCalledWith({
        where: { id: "unit-101" },
        data: { status: "VACANT" },
      });
      expect(payoutUpdateManySpy).toHaveBeenCalledWith({
        where: { booking_id: "bkg-refund-1", status: "PAYOUT_PENDING" },
        data: expect.objectContaining({ status: "PAYOUT_FAILED" }),
      });
    });

    it("memproses partial_refund tanpa menimpa status hunian aktif menjadi REFUNDED", async () => {
      vi.spyOn(prisma.booking, "findUnique").mockResolvedValueOnce({
        id: "bkg-partial-1",
        status: "APPROVED",
        amount: 1000000,
        service_fee: SERVICE_FEE,
        security_deposit: 0,
        user_id: "user-1",
        refund_note: "Catatan awal",
        property: { name: "Kos Melati" },
      } as never);

      const bookingUpdateSpy = vi.fn().mockResolvedValue({});
      const payoutUpdateManySpy = vi.fn().mockResolvedValue({ count: 1 });

      vi.spyOn(prisma, "$transaction").mockImplementationOnce(
        (async (cb: (tx: Record<string, unknown>) => Promise<unknown>) => {
          return cb({
            booking: { update: bookingUpdateSpy },
            payout: { updateMany: payoutUpdateManySpy },
          });
        }) as never
      );

      const sig = signMidtrans("bkg-partial-1__1", "200", "1005000.00", mockServerKey);
      const res = await handleWebhook(
        makeWebhookRequest({
          order_id: "bkg-partial-1__1",
          status_code: "200",
          gross_amount: "1005000.00",
          signature_key: sig,
          transaction_status: "partial_refund",
          refund_amount: "250000",
          transaction_id: "trx-partial-1",
        })
      );

      expect(res.status).toBe(200);
      expect(bookingUpdateSpy).toHaveBeenCalledWith({
        where: { id: "bkg-partial-1" },
        data: {
          refund_note: expect.stringContaining("Partial refund"),
        },
      });
      // Pastikan field status TIDAK ada di payload update
      expect(bookingUpdateSpy.mock.calls[0][0].data.status).toBeUndefined();
    });

    it("memproses chargeback menjadi DISPUTED dan menahan PAYOUT_PENDING", async () => {
      vi.spyOn(prisma.booking, "findUnique").mockResolvedValueOnce({
        id: "bkg-cb-1",
        status: "COMPLETED",
        amount: 1000000,
        service_fee: SERVICE_FEE,
        security_deposit: 0,
        student_name: "Andi",
        refund_note: null,
        property: {
          name: "Kos Anggrek",
          owner: { id: "owner-1" },
        },
      } as never);

      const bookingUpdateSpy = vi.fn().mockResolvedValue({});
      const payoutUpdateManySpy = vi.fn().mockResolvedValue({ count: 1 });

      vi.spyOn(prisma, "$transaction").mockImplementationOnce(
        (async (cb: (tx: Record<string, unknown>) => Promise<unknown>) => {
          return cb({
            booking: { update: bookingUpdateSpy },
            payout: { updateMany: payoutUpdateManySpy },
          });
        }) as never
      );

      const sig = signMidtrans("bkg-cb-1__1", "200", "1005000.00", mockServerKey);
      const res = await handleWebhook(
        makeWebhookRequest({
          order_id: "bkg-cb-1__1",
          status_code: "200",
          gross_amount: "1005000.00",
          signature_key: sig,
          transaction_status: "chargeback",
          transaction_id: "trx-cb-1",
        })
      );

      expect(res.status).toBe(200);
      expect(bookingUpdateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "bkg-cb-1" },
          data: expect.objectContaining({
            status: "DISPUTED",
            refund_note: expect.stringContaining("chargeback"),
          }),
        })
      );
      expect(payoutUpdateManySpy).toHaveBeenCalledWith({
        where: { booking_id: "bkg-cb-1", status: "PAYOUT_PENDING" },
        data: expect.objectContaining({ status: "PAYOUT_FAILED" }),
      });
    });

    it("tidak menambah available_rooms pada webhook expire/refund untuk booking perpanjangan (is_renewal: true)", async () => {
      vi.spyOn(prisma.booking, "findUnique").mockResolvedValueOnce({
        id: "bkg-renew-ref",
        status: "PAID",
        is_renewal: true,
        amount: 1000000,
        service_fee: SERVICE_FEE,
        security_deposit: 0,
        property_id: "prop-1",
        room_type_id: "rt-1",
        student_name: "Budi",
        property: { name: "Kos Mawar", owner: { id: "owner-1" } },
      } as never);

      const bookingUpdateManySpy = vi.fn().mockResolvedValue({ count: 1 });
      const propUpdateSpy = vi.fn();
      const rtUpdateSpy = vi.fn();
      const payoutUpdateManySpy = vi.fn().mockResolvedValue({ count: 1 });

      vi.spyOn(prisma, "$transaction").mockImplementationOnce(
        (async (cb: (tx: Record<string, unknown>) => Promise<unknown>) => {
          return cb({
            booking: { updateMany: bookingUpdateManySpy },
            property: { update: propUpdateSpy },
            roomType: { update: rtUpdateSpy },
            payout: { updateMany: payoutUpdateManySpy },
            magicLink: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
          });
        }) as never
      );

      const sig = signMidtrans("bkg-renew-ref__1", "200", "1005000.00", mockServerKey);
      const res = await handleWebhook(
        makeWebhookRequest({
          order_id: "bkg-renew-ref__1",
          status_code: "200",
          gross_amount: "1005000.00",
          signature_key: sig,
          transaction_status: "refund",
          transaction_id: "trx-renew-ref-1",
        })
      );

      expect(res.status).toBe(200);
      expect(propUpdateSpy).not.toHaveBeenCalled();
      expect(rtUpdateSpy).not.toHaveBeenCalled();
    });

    it("memproses refund Invoice: mengubah ke REFUNDED, membatalkan PAYOUT_PENDING, dan mengurangi saldo PayoutBatch", async () => {
      vi.spyOn(prisma.invoice, "findFirst").mockResolvedValueOnce({
        id: "inv-ref-1",
        invoice_number: "INV-202612-REF",
        status: "PAID",
        total_amount: 855000,
      } as never);

      const invoiceUpdateManySpy = vi.fn().mockResolvedValue({ count: 1 });
      const payoutUpdateManySpy = vi.fn().mockResolvedValue({ count: 1 });
      const payoutBatchUpdateManySpy = vi.fn().mockResolvedValue({ count: 1 });

      vi.spyOn(prisma, "$transaction").mockImplementationOnce(
        (async (cb: (tx: Record<string, unknown>) => Promise<unknown>) => {
          return cb({
            invoice: { updateMany: invoiceUpdateManySpy },
            payout: {
              findUnique: vi.fn().mockResolvedValue({
                id: "pay-inv-1",
                invoice_id: "inv-ref-1",
                status: "PAYOUT_PENDING",
                batch_id: "batch-inv-1",
                net_amount: 850000,
              }),
              updateMany: payoutUpdateManySpy,
            },
            payoutBatch: {
              updateMany: payoutBatchUpdateManySpy,
            },
          });
        }) as never
      );

      const sig = signMidtrans("INV__inv-ref-1", "200", "855000.00", mockServerKey);
      const res = await handleWebhook(
        makeWebhookRequest({
          order_id: "INV__inv-ref-1",
          status_code: "200",
          gross_amount: "855000.00",
          signature_key: sig,
          transaction_status: "refund",
          transaction_id: "trx-inv-ref-1",
        })
      );

      expect(res.status).toBe(200);
      expect(invoiceUpdateManySpy).toHaveBeenCalledWith({
        where: { id: "inv-ref-1", status: "PAID" },
        data: { status: "REFUNDED" },
      });
      expect(payoutUpdateManySpy).toHaveBeenCalledWith({
        where: { id: "pay-inv-1", status: "PAYOUT_PENDING" },
        data: expect.objectContaining({ status: "PAYOUT_FAILED", batch_id: null }),
      });
      expect(payoutBatchUpdateManySpy).toHaveBeenCalledWith({
        where: {
          id: "batch-inv-1",
          status: "BATCH_PENDING",
          total_amount: { gte: 850000 },
          total_items: { gte: 1 },
        },
        data: {
          total_amount: { decrement: 850000 },
          total_items: { decrement: 1 },
        },
      });
    });

    it("mengabaikan settlement berulang pada Invoice yang sudah PAID (state-machine guard)", async () => {
      vi.spyOn(prisma.invoice, "findFirst").mockResolvedValueOnce({
        id: "inv-paid-1",
        invoice_number: "INV-202612-PAID",
        status: "PAID",
        total_amount: 855000,
      } as never);
      const invoiceUpdateManySpy = vi.spyOn(prisma.invoice, "updateMany");

      const sig = signMidtrans("INV__inv-paid-1", "200", "855000.00", mockServerKey);
      const res = await handleWebhook(
        makeWebhookRequest({
          order_id: "INV__inv-paid-1",
          status_code: "200",
          gross_amount: "855000.00",
          signature_key: sig,
          transaction_status: "settlement",
          transaction_id: "trx-inv-paid-dup",
        })
      );

      expect(res.status).toBe(200);
      expect(invoiceUpdateManySpy).not.toHaveBeenCalled();
    });
  });

  describe("5. evaluateMidtransStatus() & fulfillPaidBooking() Guard", () => {
    it("memetakan status refund, partial_refund, chargeback, dan capture+deny dengan benar", () => {
      expect(evaluateMidtransStatus("refund")).toBe("REFUNDED");
      expect(evaluateMidtransStatus("partial_refund")).toBe("PARTIAL_REFUNDED");
      expect(evaluateMidtransStatus("chargeback")).toBe("DISPUTED");
      expect(evaluateMidtransStatus("partial_chargeback")).toBe("DISPUTED");
      expect(evaluateMidtransStatus("capture", "deny")).toBe("CANCELLED");
    });

    it("fulfillPaidBooking menolak status terminal (DISPUTED/REFUNDED) dan menganggap idempotent status pasca-bayar (APPROVED)", async () => {
      const approvedResult = await fulfillPaidBooking({
        bookingId: "bkg-app",
        existingBooking: { id: "bkg-app", status: "APPROVED" },
      });
      expect(approvedResult.success).toBe(true);
      expect(approvedResult.alreadyPaid).toBe(true);

      const disputedResult = await fulfillPaidBooking({
        bookingId: "bkg-disp",
        existingBooking: { id: "bkg-disp", status: "DISPUTED" },
      });
      expect(disputedResult.success).toBe(false);
    });
  });
});

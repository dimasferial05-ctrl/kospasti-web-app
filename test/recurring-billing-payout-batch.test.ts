import { describe, it, expect, vi, beforeEach } from "vitest";
import crypto from "crypto";
import { RECURRING_BILLING_ELIGIBLE_STATUSES } from "@/lib/booking-statuses";
import {
  BOOKINGS_FALLBACK_PATH,
  generateMonthlyInvoices,
  sendDueBillingReminders,
} from "@/lib/recurring-billing-processor";
import {
  detachRefundedInvoicePayoutFromBatch,
  enqueueInvoiceToPayoutBatch,
  PAYOUT_BATCH_PENDING_STATUS,
} from "@/lib/payout-batch-service";
import { POST as handleWebhook } from "@/app/api/webhooks/payment/route";
import { prisma } from "@/lib/prisma";
import * as midtransLib from "@/lib/midtrans";
import * as whatsappLib from "@/lib/whatsapp";
import * as notificationsLib from "@/lib/notifications";

vi.mock("@/lib/whatsapp", () => ({
  sendWhatsAppMessage: vi.fn().mockResolvedValue({ success: true }),
}));

vi.mock("@/lib/notifications", () => ({
  createInAppNotification: vi.fn().mockResolvedValue({ id: "notif-pay09" }),
}));

vi.mock("@/lib/midtrans", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/midtrans")>();
  return {
    ...actual,
    createSnapTransaction: vi.fn().mockResolvedValue({
      token: "snap-pay09-token",
      redirect_url: "https://app.sandbox.midtrans.com/snap/v2/vtweb/snap-pay09",
    }),
  };
});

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

describe("Recurring Billing, Fallback Route & PayoutBatch Integration (PAY-09 / #471)", () => {
  const mockServerKey = "SB-Mid-server-pay09-test-key";

  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.MIDTRANS_SERVER_KEY = mockServerKey;
    process.env.NEXT_PUBLIC_APP_URL = "https://kospasti.id";

    vi.spyOn(whatsappLib, "sendWhatsAppMessage").mockResolvedValue({
      success: true,
    } as never);
    vi.spyOn(notificationsLib, "createInAppNotification").mockResolvedValue({
      id: "notif-1",
    } as never);
  });

  describe("1. AC #1: Filter Status Penghuni Aktif (COMPLETED, PAYOUT_PENDING, PAYOUT_PAID) & Komisi 0% pada H-14", () => {
    it("memfilter booking dengan RECURRING_BILLING_ELIGIBLE_STATUSES dan checkout_confirmed_at: null", async () => {
      const findManySpy = vi
        .spyOn(prisma.booking, "findMany")
        .mockResolvedValueOnce([] as never);

      await generateMonthlyInvoices(new Date("2026-12-01T00:00:00.000Z"));

      expect(RECURRING_BILLING_ELIGIBLE_STATUSES).toContain("COMPLETED");
      expect(RECURRING_BILLING_ELIGIBLE_STATUSES).toContain("PAYOUT_PENDING");
      expect(RECURRING_BILLING_ELIGIBLE_STATUSES).toContain("PAYOUT_PAID");
      expect(findManySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            status: { in: RECURRING_BILLING_ELIGIBLE_STATUSES },
            checkout_confirmed_at: null,
            is_renewal: false,
          },
        })
      );
    });

    it("menerbitkan Invoice tepat pada H-14 dengan platform_fee = 0, service_fee = 5000, dan net_owner_amount = 100% sewa", async () => {
      // move_in_date = 1 Des -> periode 2 due_date = 1 Jan
      // refDate = 18 Des -> tepat 14 hari sebelum 1 Jan
      const refDate = new Date("2026-12-18T00:00:00.000Z");
      const moveInDate = new Date("2026-12-01T00:00:00.000Z");

      const completedBooking = {
        id: "bkg-completed-1",
        property_id: "prop-1",
        status: "COMPLETED",
        student_name: "Andi",
        student_whatsapp: "081234567890",
        move_in_date: moveInDate,
        amount: 850000,
        user_id: "user-1",
        property: {
          id: "prop-1",
          name: "Kos Melati",
          price_per_month: 850000,
          owner_id: "owner-1",
          owner: { id: "owner-1" },
        },
        room_type: { price_per_month: 850000 },
        user: { email: "andi@example.com" },
        invoices: [],
      };

      vi.spyOn(prisma.booking, "findMany").mockResolvedValueOnce([
        completedBooking,
      ] as never);
      const createInvoiceSpy = vi
        .spyOn(prisma.invoice, "create")
        .mockResolvedValueOnce({ id: "inv-h14-1" } as never);

      const res = await generateMonthlyInvoices(refDate);

      expect(res.createdCount).toBe(1);
      const payload = createInvoiceSpy.mock.calls[0][0].data;
      expect(payload.month_period).toBe(2);
      expect(payload.amount).toBe(850000);
      expect(payload.platform_fee).toBe(0);
      expect(payload.service_fee).toBe(5000);
      expect(payload.total_amount).toBe(855000);
      expect(payload.net_owner_amount).toBe(850000);
    });

    it("belum menerbitkan Invoice jika jatuh tempo masih H-15", async () => {
      const refDate = new Date("2026-12-17T00:00:00.000Z");
      const moveInDate = new Date("2026-12-01T00:00:00.000Z");

      vi.spyOn(prisma.booking, "findMany").mockResolvedValueOnce([
        {
          id: "bkg-h15",
          property_id: "prop-1",
          move_in_date: moveInDate,
          amount: 850000,
          property: { owner_id: "owner-1", price_per_month: 850000 },
          invoices: [],
        },
      ] as never);
      const createSpy = vi.spyOn(prisma.invoice, "create");

      const res = await generateMonthlyInvoices(refDate);
      expect(res.createdCount).toBe(0);
      expect(createSpy).not.toHaveBeenCalled();
    });
  });

  describe("2. AC #2: URL Fallback /profil?tab=bookings Tanpa 404", () => {
    it("menggunakan /profil?tab=bookings saat createSnapTransaction gagal", async () => {
      const refDate = new Date("2026-12-18T00:00:00.000Z");
      vi.spyOn(midtransLib, "createSnapTransaction").mockRejectedValueOnce(
        new Error("Midtrans timeout")
      );
      vi.spyOn(prisma.booking, "findMany").mockResolvedValueOnce([
        {
          id: "bkg-snap-fail",
          property_id: "prop-1",
          student_name: "Budi",
          student_whatsapp: "08123456789",
          move_in_date: new Date("2026-12-01T00:00:00.000Z"),
          amount: 850000,
          property: {
            name: "Kos Mawar",
            owner_id: "owner-1",
            price_per_month: 850000,
          },
          invoices: [],
        },
      ] as never);
      const createInvoiceSpy = vi
        .spyOn(prisma.invoice, "create")
        .mockResolvedValueOnce({ id: "inv-fb-1" } as never);

      await generateMonthlyInvoices(refDate);

      expect(BOOKINGS_FALLBACK_PATH).toBe("/profil?tab=bookings");
      const data = createInvoiceSpy.mock.calls[0][0].data;
      expect(data.snap_redirect_url).toBe("https://kospasti.id/profil?tab=bookings");
      expect(data.snap_redirect_url).not.toContain("/pesanan");
    });

    it("mengirim tautan fallback /profil?tab=bookings pada pengingat WA jika snap_redirect_url kosong", async () => {
      const refDate = new Date("2026-12-08T00:00:00.000Z");
      const dueDateH7 = new Date("2026-12-15T00:00:00.000Z");

      vi.spyOn(prisma.invoice, "findMany").mockResolvedValueOnce([
        {
          id: "inv-fb-wa-1",
          month_period: 2,
          total_amount: 855000,
          due_date: dueDateH7,
          status: "PENDING",
          reminder_h7_sent_at: null,
          reminder_h3_sent_at: null,
          snap_redirect_url: null,
          user_id: "user-1",
          booking: {
            student_name: "Siti",
            student_whatsapp: "081987654321",
            property: { name: "Kos Anggrek" },
          },
        },
      ] as never);
      vi.spyOn(prisma.invoice, "update").mockResolvedValueOnce({} as never);
      const waSpy = vi.spyOn(whatsappLib, "sendWhatsAppMessage");
      const notifSpy = vi.spyOn(notificationsLib, "createInAppNotification");

      const res = await sendDueBillingReminders(refDate);

      expect(res.remindersH7Sent).toBe(1);
      expect(waSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining("https://kospasti.id/profil?tab=bookings"),
        })
      );
      expect(notifSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          link: "https://kospasti.id/profil?tab=bookings",
        })
      );
    });
  });

  describe("3. AC #3: Integrasi PayoutBatch (BATCH_PENDING) saat Pelunasan & Refund Invoice", () => {
    it("pelunasan Invoice pertama via webhook membuat PayoutBatch BATCH_PENDING & Payout MONTHLY_RENEWAL 100% net", async () => {
      const orderId = "INV__inv-batch-1";
      const sig = signMidtrans(orderId, "200", "855000.00", mockServerKey);

      vi.spyOn(prisma.webhookEvent, "findUnique").mockResolvedValueOnce(null);
      vi.spyOn(prisma.webhookEvent, "create").mockResolvedValueOnce({
        id: "evt-b1",
      } as never);
      vi.spyOn(prisma.webhookEvent, "update").mockResolvedValueOnce({
        id: "evt-b1",
      } as never);
      vi.spyOn(prisma.invoice, "findFirst").mockResolvedValueOnce({
        id: "inv-batch-1",
        invoice_number: "INV-202612-001",
        owner_id: "owner-kos-1",
        month_period: 2,
        amount: 850000,
        platform_fee: 0,
        net_owner_amount: 850000,
        total_amount: 855000,
        status: "PENDING",
        booking: {
          student_name: "Rina",
          student_whatsapp: "081234567890",
          property: { name: "Kos Mawar" },
        },
      } as never);

      const batchCreateSpy = vi
        .fn()
        .mockResolvedValue({ id: "batch-new-1", status: PAYOUT_BATCH_PENDING_STATUS });
      const payoutCreateSpy = vi
        .fn()
        .mockResolvedValue({ id: "pay-inv-new-1", net_amount: 850000 });
      const invoiceUpdateSpy = vi.fn().mockResolvedValue({});

      vi.spyOn(prisma, "$transaction").mockImplementationOnce(
        (async (cb: (tx: Record<string, unknown>) => Promise<unknown>) => {
          return cb({
            invoice: {
              updateMany: vi.fn().mockResolvedValue({ count: 1 }),
              update: invoiceUpdateSpy,
            },
            payout: {
              findUnique: vi.fn().mockResolvedValue(null),
              create: payoutCreateSpy,
            },
            payoutBatch: {
              findFirst: vi.fn().mockResolvedValue(null),
              create: batchCreateSpy,
              updateMany: vi.fn().mockResolvedValue({ count: 1 }),
            },
          });
        }) as never
      );

      const req = new Request("http://localhost:3000/api/webhooks/payment", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          order_id: orderId,
          status_code: "200",
          gross_amount: "855000.00",
          signature_key: sig,
          transaction_status: "settlement",
          payment_type: "qris",
          transaction_id: "trx-batch-1",
        }),
      });

      const res = await handleWebhook(req);
      expect(res.status).toBe(200);

      expect(batchCreateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            owner_id: "owner-kos-1",
            status: "BATCH_PENDING",
            total_amount: 850000,
            total_items: 1,
          }),
        })
      );
      expect(payoutCreateSpy).toHaveBeenCalledWith({
        data: expect.objectContaining({
          booking_id: null,
          invoice_id: "inv-batch-1",
          owner_id: "owner-kos-1",
          payout_type: "MONTHLY_RENEWAL",
          batch_id: "batch-new-1",
          gross_amount: 850000,
          platform_fee: 0,
          net_amount: 850000,
          amount: 850000,
          status: "PAYOUT_PENDING",
        }),
      });
      expect(invoiceUpdateSpy).toHaveBeenCalledWith({
        where: { id: "inv-batch-1" },
        data: { payout_id: "pay-inv-new-1" },
      });
    });

    it("menggabungkan Invoice kedua milik pemilik yang sama ke PayoutBatch BATCH_PENDING yang sudah ada via updateMany atomik", async () => {
      const batchCreateSpy = vi.fn();
      const batchUpdateManySpy = vi.fn().mockResolvedValue({ count: 1 });
      const payoutCreateSpy = vi
        .fn()
        .mockResolvedValue({ id: "pay-inv-2", net_amount: 900000 });
      const invoiceUpdateSpy = vi.fn().mockResolvedValue({});

      const fakeTx = {
        payout: {
          findUnique: vi.fn().mockResolvedValue(null),
          create: payoutCreateSpy,
        },
        payoutBatch: {
          findFirst: vi.fn().mockResolvedValue({
            id: "batch-existing-1",
            status: "BATCH_PENDING",
            total_amount: 850000,
            total_items: 1,
          }),
          create: batchCreateSpy,
          updateMany: batchUpdateManySpy,
        },
        invoice: {
          update: invoiceUpdateSpy,
        },
      };

      const result = await enqueueInvoiceToPayoutBatch(fakeTx as never, {
        id: "inv-2",
        owner_id: "owner-kos-1",
        amount: 900000,
        platform_fee: 0,
        net_owner_amount: 900000,
      });

      expect(result.createdNewPayout).toBe(true);
      expect(result.batchId).toBe("batch-existing-1");
      expect(batchCreateSpy).not.toHaveBeenCalled();
      expect(batchUpdateManySpy).toHaveBeenCalledWith({
        where: { id: "batch-existing-1", status: "BATCH_PENDING" },
        data: {
          total_amount: { increment: 900000 },
          total_items: { increment: 1 },
        },
      });
    });

    it("membuat PayoutBatch baru jika batch lama baru saja berpindah ke PROCESSING (updateMany count = 0)", async () => {
      const batchCreateSpy = vi
        .fn()
        .mockResolvedValue({ id: "batch-fresh-2", status: "BATCH_PENDING" });
      const batchUpdateManySpy = vi.fn().mockResolvedValue({ count: 0 });
      const payoutCreateSpy = vi
        .fn()
        .mockResolvedValue({ id: "pay-inv-3", net_amount: 900000 });

      const fakeTx = {
        payout: {
          findUnique: vi.fn().mockResolvedValue(null),
          create: payoutCreateSpy,
        },
        payoutBatch: {
          findFirst: vi.fn().mockResolvedValue({
            id: "batch-now-processing",
            status: "BATCH_PENDING",
          }),
          create: batchCreateSpy,
          updateMany: batchUpdateManySpy,
        },
        invoice: {
          update: vi.fn().mockResolvedValue({}),
        },
      };

      const result = await enqueueInvoiceToPayoutBatch(fakeTx as never, {
        id: "inv-3",
        owner_id: "owner-kos-1",
        amount: 900000,
        platform_fee: 0,
        net_owner_amount: 900000,
      });

      expect(result.batchId).toBe("batch-fresh-2");
      expect(batchCreateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            total_amount: 900000,
            total_items: 1,
            status: "BATCH_PENDING",
          }),
        })
      );
      expect(payoutCreateSpy).toHaveBeenCalledWith({
        data: expect.objectContaining({ batch_id: "batch-fresh-2" }),
      });
    });

    it("idempotensi: tidak membuat Payout ganda jika invoice_id sudah terdaftar", async () => {
      const payoutCreateSpy = vi.fn();
      const batchUpdateSpy = vi.fn();

      const fakeTx = {
        payout: {
          findUnique: vi.fn().mockResolvedValue({
            id: "pay-existing",
            batch_id: "batch-existing-1",
            net_amount: 850000,
          }),
          create: payoutCreateSpy,
        },
        payoutBatch: { update: batchUpdateSpy },
      };

      const result = await enqueueInvoiceToPayoutBatch(fakeTx as never, {
        id: "inv-dup",
        owner_id: "owner-kos-1",
        amount: 850000,
      });

      expect(result.createdNewPayout).toBe(false);
      expect(result.payoutId).toBe("pay-existing");
      expect(payoutCreateSpy).not.toHaveBeenCalled();
      expect(batchUpdateSpy).not.toHaveBeenCalled();
    });

    it("detachRefundedInvoicePayoutFromBatch membatalkan Payout dan mengurangi saldo PayoutBatch BATCH_PENDING secara atomik", async () => {
      const batchUpdateManySpy = vi.fn().mockResolvedValue({ count: 1 });
      const payoutUpdateManySpy = vi.fn().mockResolvedValue({ count: 1 });

      const fakeTx = {
        payout: {
          findUnique: vi.fn().mockResolvedValue({
            id: "pay-to-detach",
            invoice_id: "inv-ref",
            status: "PAYOUT_PENDING",
            batch_id: "batch-active-1",
            net_amount: 850000,
          }),
          updateMany: payoutUpdateManySpy,
        },
        payoutBatch: {
          updateMany: batchUpdateManySpy,
        },
      };

      await detachRefundedInvoicePayoutFromBatch(fakeTx as never, "inv-ref");

      expect(payoutUpdateManySpy).toHaveBeenCalledWith({
        where: { id: "pay-to-detach", status: "PAYOUT_PENDING" },
        data: expect.objectContaining({ status: "PAYOUT_FAILED", batch_id: null }),
      });
      expect(batchUpdateManySpy).toHaveBeenCalledWith({
        where: {
          id: "batch-active-1",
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
  });
});

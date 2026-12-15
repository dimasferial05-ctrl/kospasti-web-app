import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { NextRequest } from "next/server";
import { POST as handleWebhook } from "@/app/api/webhooks/payment/route";
import { GET as syncBookingStatus } from "@/app/api/bookings/[id]/sync-status/route";
import { POST as submitDispute } from "@/app/api/user/bookings/[id]/dispute/route";
import { POST as processAdminPayoutBatch } from "@/app/api/admin/payouts/batch/route";
import {
  ESCROW_GRACE_PERIOD_MS,
  isEscrowGracePeriodElapsed,
  processReadyPayouts,
} from "@/lib/payout-processor";
import { runRecurringBillingProcess } from "@/lib/recurring-billing-processor";
import { isBookingPaidStatus } from "@/lib/booking-statuses";
import { resolvePayoutMetrics } from "@/lib/payout-metrics";
import { prisma } from "@/lib/prisma";
import * as nextHeaders from "next/headers";
import * as authLib from "@/lib/auth";
import * as adminAuthLib from "@/lib/admin-auth";
import * as whatsappLib from "@/lib/whatsapp";
import * as notificationsLib from "@/lib/notifications";
import * as payoutBatchService from "@/lib/payout-batch-service";

vi.mock("next/headers", () => ({
  cookies: vi.fn(),
}));

vi.mock("@/lib/whatsapp", () => ({
  sendWhatsAppMessage: vi.fn().mockResolvedValue({ success: true }),
}));

vi.mock("@/lib/email", () => ({
  sendBookingReceiptEmail: vi.fn().mockResolvedValue({ success: true }),
}));

vi.mock("@/lib/notifications", () => ({
  createInAppNotification: vi.fn().mockResolvedValue({ id: "notif-1" }),
  notifyEscrowReleased: vi.fn().mockResolvedValue({ success: true }),
  notifyPayoutProcessed: vi.fn().mockResolvedValue({ success: true }),
}));

const MOCK_SERVER_KEY = "SB-Mid-server-pay12-e2e-test-key";

function signMidtrans(
  orderId: string,
  statusCode: string,
  grossAmount: string,
  serverKey: string = MOCK_SERVER_KEY
): string {
  return crypto
    .createHash("sha512")
    .update(`${orderId}${statusCode}${grossAmount}${serverKey}`)
    .digest("hex");
}

function makeWebhookReq(payload: Record<string, unknown>): Request {
  return new Request("http://localhost:3000/api/webhooks/payment", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

function makeBookingFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: "bkg-e2e-1",
    user_id: "user-1",
    property_id: "prop-1",
    room_type_id: "rt-1",
    student_name: "Dimas Ferial",
    student_whatsapp: "081234567890",
    move_in_date: new Date("2026-12-20T00:00:00.000Z"),
    status: "PENDING",
    is_renewal: false,
    amount: 1000000,
    service_fee: 5000,
    security_deposit: 0,
    latest_order_id: "bkg-e2e-1__order1",
    commission_rate: 0.05,
    commission_amount: 0,
    net_owner_amount: 0,
    created_at: new Date("2026-12-15T00:00:00.000Z"),
    property: {
      id: "prop-1",
      name: "Kos Graha Subang",
      available_rooms: 3,
      price_per_month: 1000000,
      owner_id: "owner-1",
      owner: {
        id: "owner-1",
        name: "Ibu Ratna",
        whatsapp_number: "081111111111",
      },
    },
    room_type: {
      id: "rt-1",
      name: "Kamar AC",
      price_per_month: 1000000,
      available_rooms: 2,
    },
    user: {
      id: "user-1",
      email: "dimas@example.com",
    },
    ...overrides,
  };
}

describe("Midtrans E2E 15 Skenario Uji (PAY-12 / #474)", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    process.env = {
      ...originalEnv,
      NODE_ENV: "test",
      MIDTRANS_SERVER_KEY: MOCK_SERVER_KEY,
      MIDTRANS_IS_PRODUCTION: "false",
      IRIS_SIMULATION: "true",
    };
    delete process.env.MIDTRANS_SIGNATURE_KEY;

    vi.spyOn(prisma.webhookEvent, "findUnique").mockResolvedValue(null);
    vi.spyOn(prisma.webhookEvent, "create").mockResolvedValue({
      id: "evt-1",
    } as never);
    vi.spyOn(prisma.webhookEvent, "update").mockResolvedValue({
      id: "evt-1",
    } as never);
    vi.spyOn(prisma.magicLink, "updateMany").mockResolvedValue({ count: 1 });
    vi.spyOn(prisma.magicLink, "create").mockResolvedValue({
      id: "ml-1",
      token: "magic-tok-1",
    } as never);
    vi.spyOn(whatsappLib, "sendWhatsAppMessage").mockResolvedValue({
      success: true,
    } as never);
    vi.spyOn(notificationsLib, "createInAppNotification").mockResolvedValue({
      id: "notif-1",
    } as never);
    vi.spyOn(notificationsLib, "notifyPayoutProcessed").mockResolvedValue({
      success: true,
    } as never);
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("[Skenario 01] Pembayaran sukses (settlement) melunaskan booking, menahan Payout (escrow 12h), & mengirim WA Magic Link", async () => {
    const booking = makeBookingFixture();
    vi.spyOn(prisma.booking, "findUnique").mockResolvedValue(booking as never);

    const txBookingUpdateSpy = vi.fn().mockResolvedValue({
      ...booking,
      status: "PAID",
    });
    const txPayoutCreateSpy = vi.fn();

    vi.spyOn(prisma, "$transaction").mockImplementationOnce(
      (async (cb: (tx: Record<string, unknown>) => Promise<unknown>) => {
        return cb({
          booking: { update: txBookingUpdateSpy },
          property: { update: vi.fn() },
          roomType: { update: vi.fn() },
          payout: { create: txPayoutCreateSpy, upsert: txPayoutCreateSpy },
        });
      }) as never
    );

    const payload = {
      order_id: "bkg-e2e-1__order1",
      status_code: "200",
      gross_amount: "1005000.00",
      transaction_status: "settlement",
      transaction_id: "trx-s01",
      payment_type: "qris",
      signature_key: signMidtrans("bkg-e2e-1__order1", "200", "1005000.00"),
    };

    const res = await handleWebhook(makeWebhookReq(payload));
    expect(res.status).toBe(200);
    expect(txBookingUpdateSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: "PAID",
          commission_rate: 0.05,
          commission_amount: 50000,
        }),
      })
    );
    expect(txPayoutCreateSpy).not.toHaveBeenCalled();
    expect(prisma.magicLink.create).toHaveBeenCalledTimes(1);
    expect(whatsappLib.sendWhatsAppMessage).toHaveBeenCalled();
    expect(isBookingPaidStatus("PAID")).toBe(true);
  });

  it("[Skenario 02] Status pending mempertahankan PENDING tanpa mengubah stok kamar atau mengirim WA lunas", async () => {
    vi.spyOn(prisma.booking, "findUnique").mockResolvedValueOnce(
      makeBookingFixture() as never
    );
    const txSpy = vi.spyOn(prisma, "$transaction");
    const waSpy = vi.spyOn(whatsappLib, "sendWhatsAppMessage");

    const res = await handleWebhook(
      makeWebhookReq({
        order_id: "bkg-e2e-1__order1",
        status_code: "201",
        gross_amount: "1005000.00",
        transaction_status: "pending",
        transaction_id: "trx-s02",
        signature_key: signMidtrans("bkg-e2e-1__order1", "201", "1005000.00"),
      })
    );

    expect(res.status).toBe(200);
    expect(txSpy).not.toHaveBeenCalled();
    expect(waSpy).not.toHaveBeenCalled();
  });

  it("[Skenario 03] Status deny membatalkan booking ke CANCELLED, memulihkan stok +1, & menginvalidasi MagicLink", async () => {
    vi.spyOn(prisma.booking, "findUnique").mockResolvedValueOnce(
      makeBookingFixture() as never
    );

    const propUpdateSpy = vi.fn().mockResolvedValue({ count: 1 });
    const rtUpdateSpy = vi.fn().mockResolvedValue({ count: 1 });
    const mlUpdateSpy = vi.fn().mockResolvedValue({ count: 1 });

    vi.spyOn(prisma, "$transaction").mockImplementationOnce(
      (async (cb: (tx: Record<string, unknown>) => Promise<unknown>) => {
        return cb({
          booking: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
          property: { update: propUpdateSpy },
          roomType: { update: rtUpdateSpy },
          magicLink: { updateMany: mlUpdateSpy },
        });
      }) as never
    );

    const res = await handleWebhook(
      makeWebhookReq({
        order_id: "bkg-e2e-1__order1",
        status_code: "202",
        gross_amount: "1005000.00",
        transaction_status: "deny",
        transaction_id: "trx-s03",
        signature_key: signMidtrans("bkg-e2e-1__order1", "202", "1005000.00"),
      })
    );

    expect(res.status).toBe(200);
    expect(propUpdateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ data: { available_rooms: { increment: 1 } } })
    );
    expect(rtUpdateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ data: { available_rooms: { increment: 1 } } })
    );
    expect(mlUpdateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ data: { is_used: true } })
    );
  });

  it("[Skenario 04] Status expire membatalkan booking ke CANCELLED & mengembalikan stok +1 secara atomik", async () => {
    vi.spyOn(prisma.booking, "findUnique").mockResolvedValueOnce(
      makeBookingFixture() as never
    );

    const bookingUpdateManySpy = vi.fn().mockResolvedValue({ count: 1 });
    const propUpdateSpy = vi.fn().mockResolvedValue({ count: 1 });

    vi.spyOn(prisma, "$transaction").mockImplementationOnce(
      (async (cb: (tx: Record<string, unknown>) => Promise<unknown>) => {
        return cb({
          booking: { updateMany: bookingUpdateManySpy },
          property: { update: propUpdateSpy },
          roomType: { update: vi.fn().mockResolvedValue({ count: 1 }) },
          magicLink: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
        });
      }) as never
    );

    const res = await handleWebhook(
      makeWebhookReq({
        order_id: "bkg-e2e-1__order1",
        status_code: "202",
        gross_amount: "1005000.00",
        transaction_status: "expire",
        transaction_id: "trx-s04",
        signature_key: signMidtrans("bkg-e2e-1__order1", "202", "1005000.00"),
      })
    );

    expect(res.status).toBe(200);
    expect(bookingUpdateManySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "bkg-e2e-1", status: "PENDING" },
        data: expect.objectContaining({ status: "CANCELLED" }),
      })
    );
    expect(propUpdateSpy).toHaveBeenCalled();
  });

  it("[Skenario 05] Status cancel membatalkan booking ke CANCELLED & mengembalikan stok +1 secara atomik", async () => {
    vi.spyOn(prisma.booking, "findUnique").mockResolvedValueOnce(
      makeBookingFixture() as never
    );
    const propUpdateSpy = vi.fn().mockResolvedValue({ count: 1 });

    vi.spyOn(prisma, "$transaction").mockImplementationOnce(
      (async (cb: (tx: Record<string, unknown>) => Promise<unknown>) => {
        return cb({
          booking: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
          property: { update: propUpdateSpy },
          roomType: { update: vi.fn().mockResolvedValue({ count: 1 }) },
          magicLink: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
        });
      }) as never
    );

    const res = await handleWebhook(
      makeWebhookReq({
        order_id: "bkg-e2e-1__order1",
        status_code: "202",
        gross_amount: "1005000.00",
        transaction_status: "cancel",
        transaction_id: "trx-s05",
        signature_key: signMidtrans("bkg-e2e-1__order1", "202", "1005000.00"),
      })
    );

    expect(res.status).toBe(200);
    expect(propUpdateSpy).toHaveBeenCalled();
  });

  it("[Skenario 06] Webhook duplikat ditangani idempoten (200 OK) tanpa double-fulfill atau WA ganda", async () => {
    vi.spyOn(prisma.webhookEvent, "findUnique").mockResolvedValueOnce({
      id: "evt-dup",
      transaction_id: "trx-s06",
      transaction_status: "settlement",
      processing_status: "PROCESSED",
    } as never);
    const bookingFindSpy = vi.spyOn(prisma.booking, "findUnique");
    const waSpy = vi.spyOn(whatsappLib, "sendWhatsAppMessage");

    const res = await handleWebhook(
      makeWebhookReq({
        order_id: "bkg-e2e-1__order1",
        status_code: "200",
        gross_amount: "1005000.00",
        transaction_status: "settlement",
        transaction_id: "trx-s06",
        signature_key: signMidtrans("bkg-e2e-1__order1", "200", "1005000.00"),
      })
    );

    expect(res.status).toBe(200);
    expect(bookingFindSpy).not.toHaveBeenCalled();
    expect(waSpy).not.toHaveBeenCalled();
  });

  it("[Skenario 07] Invalid signature_key ditolak 401 Unauthorized tanpa menyentuh database", async () => {
    const bookingFindSpy = vi.spyOn(prisma.booking, "findUnique");

    const res = await handleWebhook(
      makeWebhookReq({
        order_id: "bkg-e2e-1__order1",
        status_code: "200",
        gross_amount: "1005000.00",
        transaction_status: "settlement",
        transaction_id: "trx-s07",
        signature_key: "forged-signature",
      })
    );

    expect(res.status).toBe(401);
    expect(bookingFindSpy).not.toHaveBeenCalled();
  });

  it("[Skenario 08] Nominal gross_amount tidak cocok (meski signature valid) ditolak 422", async () => {
    vi.spyOn(prisma.booking, "findUnique").mockResolvedValueOnce(
      makeBookingFixture() as never
    );
    const txSpy = vi.spyOn(prisma, "$transaction");

    const res = await handleWebhook(
      makeWebhookReq({
        order_id: "bkg-e2e-1__order1",
        status_code: "200",
        gross_amount: "10000.00",
        transaction_status: "settlement",
        transaction_id: "trx-s08",
        signature_key: signMidtrans("bkg-e2e-1__order1", "200", "10000.00"),
      })
    );

    expect(res.status).toBe(422);
    expect(txSpy).not.toHaveBeenCalled();
  });

  it("[Skenario 09] Invalid order_id & stale order_id diabaikan aman (IGNORED) tanpa mengubah status booking", async () => {
    vi.spyOn(prisma.booking, "findUnique").mockResolvedValueOnce(null);
    const missingRes = await handleWebhook(
      makeWebhookReq({
        order_id: "bkg-not-found__1",
        status_code: "200",
        gross_amount: "1005000.00",
        transaction_status: "settlement",
        transaction_id: "trx-s09a",
        signature_key: signMidtrans("bkg-not-found__1", "200", "1005000.00"),
      })
    );
    const missingBody = await missingRes.json();
    expect(missingRes.status).toBe(200);
    expect(missingBody.message).toContain("order not found");

    vi.spyOn(prisma.booking, "findUnique").mockResolvedValueOnce(
      makeBookingFixture({ latest_order_id: "bkg-e2e-1__order2" }) as never
    );
    const txSpy = vi.spyOn(prisma, "$transaction");
    const staleRes = await handleWebhook(
      makeWebhookReq({
        order_id: "bkg-e2e-1__order1",
        status_code: "202",
        gross_amount: "1005000.00",
        transaction_status: "expire",
        transaction_id: "trx-s09b",
        signature_key: signMidtrans("bkg-e2e-1__order1", "202", "1005000.00"),
      })
    );
    expect(staleRes.status).toBe(200);
    expect(txSpy).not.toHaveBeenCalled();
  });

  it("[Skenario 10] Halaman checkout menangani onClose popup Snap, polling status, & tidak memiliki QRIS statis", () => {
    const checkoutPath = path.resolve(
      __dirname,
      "../src/app/checkout/[bookingId]/page.tsx"
    );
    const content = fs.readFileSync(checkoutPath, "utf-8");

    expect(content).toContain("onClose");
    expect(content).toContain("Periksa Status Pembayaran");
    expect(content).toContain("/sync-status");
    expect(content).not.toContain("NMID: ID1020000123456");
  });

  it("[Skenario 11] Delayed webhook dipulihkan via GET /api/bookings/[id]/sync-status dari Midtrans Core API", async () => {
    vi.spyOn(nextHeaders, "cookies").mockResolvedValue({
      get: vi.fn((name: string) =>
        name === "user_token" ? { value: "valid-user-token" } : undefined
      ),
    } as never);
    vi.spyOn(authLib, "verifyUserToken").mockResolvedValue({
      userId: "user-1",
      email: "dimas@example.com",
      role: "USER",
    } as never);

    const pendingBooking = makeBookingFixture({ status: "PENDING" });
    vi.spyOn(prisma.booking, "findUnique").mockResolvedValue(
      pendingBooking as never
    );

    vi.spyOn(global, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          status_code: "200",
          order_id: "bkg-e2e-1__order1",
          transaction_id: "trx-sync-11",
          transaction_status: "settlement",
          gross_amount: "1005000.00",
          payment_type: "bca_va",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );

    const txBookingUpdateSpy = vi.fn().mockResolvedValue({
      ...pendingBooking,
      status: "PAID",
    });
    vi.spyOn(prisma, "$transaction").mockImplementationOnce(
      (async (cb: (tx: Record<string, unknown>) => Promise<unknown>) => {
        return cb({
          booking: { update: txBookingUpdateSpy },
          property: { update: vi.fn() },
          roomType: { update: vi.fn() },
          payout: { create: vi.fn() },
        });
      }) as never
    );

    const req = new NextRequest(
      "http://localhost:3000/api/bookings/bkg-e2e-1/sync-status"
    );
    const res = await syncBookingStatus(req, {
      params: Promise.resolve({ id: "bkg-e2e-1" }),
    });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data.status).toBe("PAID");
    expect(prisma.magicLink.create).toHaveBeenCalled();
  });

  it("[Skenario 12] Escrow 12 jam: menahan Payout < 12 jam dan merilis Payout (komisi 5%) setelah >= 12 jam", async () => {
    const now = new Date("2026-12-15T12:00:00.000Z");
    const checkinUnder12h = new Date(
      now.getTime() - ESCROW_GRACE_PERIOD_MS + 60_000
    );
    const checkinOver12h = new Date(
      now.getTime() - ESCROW_GRACE_PERIOD_MS - 60_000
    );

    expect(isEscrowGracePeriodElapsed(checkinUnder12h, now)).toBe(false);
    expect(isEscrowGracePeriodElapsed(checkinOver12h, now)).toBe(true);

    vi.spyOn(prisma.booking, "findMany").mockResolvedValueOnce([
      {
        id: "bkg-escrow-12h",
        status: "COMPLETED",
        is_renewal: false,
        amount: 1000000,
        commission_rate: 0.05,
        checkin_confirmed_at: checkinOver12h,
        student_name: "Dimas",
        property: {
          id: "prop-1",
          name: "Kos Graha Subang",
          owner_id: "owner-1",
          price_per_month: 1000000,
          owner: {
            id: "owner-1",
            name: "Ibu Ratna",
            whatsapp_number: "081111111111",
          },
        },
        room_type: null,
      },
    ] as never);

    const bookingUpdateManySpy = vi.fn().mockResolvedValue({ count: 1 });
    const payoutCreateSpy = vi.fn().mockResolvedValue({ id: "pay-12h" });
    vi.spyOn(prisma, "$transaction").mockImplementationOnce(
      (async (cb: (tx: Record<string, unknown>) => Promise<unknown>) => {
        return cb({
          booking: { updateMany: bookingUpdateManySpy },
          payout: { create: payoutCreateSpy },
        });
      }) as never
    );

    const processed = await processReadyPayouts(now);
    expect(processed).toBe(1);
    expect(payoutCreateSpy).toHaveBeenCalledWith({
      data: expect.objectContaining({
        booking_id: "bkg-escrow-12h",
        payout_type: "INITIAL_BOOKING",
        gross_amount: 1000000,
        platform_fee: 50000,
        net_amount: 950000,
        status: "PAYOUT_PENDING",
      }),
    });
  });

  it("[Skenario 13] Dispute <= 12 jam berhasil (DISPUTED) & > 12 jam ditolak (400)", async () => {
    vi.spyOn(nextHeaders, "cookies").mockResolvedValue({
      get: vi.fn((name: string) =>
        name === "user_token" ? { value: "valid-user-token" } : undefined
      ),
    } as never);
    vi.spyOn(authLib, "verifyUserToken").mockResolvedValue({
      userId: "user-1",
      email: "dimas@example.com",
      role: "USER",
    } as never);

    // Dalam 12 jam -> sukses
    vi.spyOn(prisma.booking, "findUnique").mockResolvedValueOnce(
      makeBookingFixture({
        status: "COMPLETED",
        checkin_confirmed_at: new Date(Date.now() - 2 * 60 * 60 * 1000),
      }) as never
    );
    const updateManySpy = vi
      .spyOn(prisma.booking, "updateMany")
      .mockResolvedValueOnce({ count: 1 });

    const okRes = await submitDispute(
      new Request("http://localhost:3000/api/user/bookings/bkg-e2e-1/dispute", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          reason: "AC kamar mati total saat baru masuk dan tidak dingin.",
        }),
      }),
      { params: Promise.resolve({ id: "bkg-e2e-1" }) }
    );
    expect(okRes.status).toBe(200);
    expect(updateManySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "DISPUTED" }),
      })
    );

    // Lewat 12 jam -> ditolak 400
    vi.spyOn(prisma.booking, "findUnique").mockResolvedValueOnce(
      makeBookingFixture({
        status: "COMPLETED",
        checkin_confirmed_at: new Date(Date.now() - 14 * 60 * 60 * 1000),
      }) as never
    );
    const lateRes = await submitDispute(
      new Request("http://localhost:3000/api/user/bookings/bkg-e2e-1/dispute", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          reason: "Terlambat mengajukan komplain lebih dari dua belas jam.",
        }),
      }),
      { params: Promise.resolve({ id: "bkg-e2e-1" }) }
    );
    expect(lateRes.status).toBe(400);
  });

  it("[Skenario 14] Renewal komisi 0% masuk PayoutBatch via webhook Invoice & cair kolektif 1x via /api/admin/payouts/batch", async () => {
    const metricsRenewal = resolvePayoutMetrics({
      payout_type: "MONTHLY_RENEWAL",
      invoice_id: "inv-ren-1",
      amount: 850000,
      gross_amount: 850000,
      platform_fee: 0,
      net_amount: 850000,
    });
    expect(metricsRenewal.commissionPercent).toBe(0);
    expect(metricsRenewal.net).toBe(850000);

    // Webhook Invoice lunas memanggil enqueueInvoiceToPayoutBatch
    vi.spyOn(prisma.invoice, "findFirst").mockResolvedValueOnce({
      id: "inv-ren-1",
      invoice_number: "INV-202612-001",
      owner_id: "owner-1",
      user_id: "user-1",
      month_period: 2,
      amount: 850000,
      platform_fee: 0,
      service_fee: 5000,
      total_amount: 855000,
      net_owner_amount: 850000,
      status: "PENDING",
      booking: {
        student_name: "Dimas",
        property: { name: "Kos Graha Subang" },
      },
      owner: { name: "Ibu Ratna", whatsapp_number: "081111111111" },
    } as never);

    const enqueueSpy = vi
      .spyOn(payoutBatchService, "enqueueInvoiceToPayoutBatch")
      .mockResolvedValueOnce({
        payoutId: "pay-inv-1",
        batchId: "batch-1",
        netAmount: 850000,
        createdNewPayout: true,
      });

    vi.spyOn(prisma, "$transaction").mockImplementationOnce(
      (async (cb: (tx: Record<string, unknown>) => Promise<unknown>) => {
        return cb({
          invoice: {
            updateMany: vi.fn().mockResolvedValue({ count: 1 }),
            update: vi.fn(),
          },
          payout: { findUnique: vi.fn().mockResolvedValue(null), create: vi.fn() },
          payoutBatch: { findFirst: vi.fn(), create: vi.fn() },
        });
      }) as never
    );

    const invWebhookRes = await handleWebhook(
      makeWebhookReq({
        order_id: "INV__INV-202612-001",
        status_code: "200",
        gross_amount: "855000.00",
        transaction_status: "settlement",
        transaction_id: "trx-inv-14",
        signature_key: signMidtrans("INV__INV-202612-001", "200", "855000.00"),
      })
    );
    expect(invWebhookRes.status).toBe(200);
    expect(enqueueSpy).toHaveBeenCalledTimes(1);

    // Admin cairkan batch via POST /api/admin/payouts/batch
    vi.spyOn(adminAuthLib, "isValidAdminRequest").mockReturnValueOnce(true);
    const batchFixture = {
      id: "batch-1",
      batch_code: "BATCH-202612-OWN1-AB12",
      owner_id: "owner-1",
      status: "BATCH_PENDING",
      updated_at: new Date("2026-12-15T00:00:00.000Z"),
      owner: {
        id: "owner-1",
        name: "Ibu Ratna",
        whatsapp_number: "081111111111",
        email: "ratna@kos.id",
        payout_method: {
          bank_name: "BCA",
          account_number: "1234567890",
          account_holder: "RATNA",
          is_verified: true,
          verified_at: new Date(),
        },
      },
      payouts: [
        {
          id: "pay-inv-1",
          booking_id: null,
          net_amount: 850000,
          amount: 850000,
          status: "PAYOUT_PENDING",
        },
        {
          id: "pay-inv-2",
          booking_id: null,
          net_amount: 900000,
          amount: 900000,
          status: "PAYOUT_PENDING",
        },
      ],
    };
    vi.spyOn(prisma.payoutBatch, "findUnique").mockResolvedValueOnce(
      batchFixture as never
    );
    vi.spyOn(prisma.payoutBatch, "updateMany").mockResolvedValueOnce({
      count: 1,
    });
    vi.spyOn(prisma.payout, "findMany").mockResolvedValueOnce(
      batchFixture.payouts as never
    );
    vi.spyOn(prisma, "$transaction").mockImplementationOnce(
      (async (cb: (tx: Record<string, unknown>) => Promise<unknown>) => {
        return cb({
          payoutBatch: {
            update: vi.fn().mockResolvedValue({
              ...batchFixture,
              status: "COMPLETED",
            }),
          },
          payout: { updateMany: vi.fn().mockResolvedValue({ count: 2 }) },
          booking: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
        });
      }) as never
    );

    const batchRes = await processAdminPayoutBatch(
      new NextRequest("http://localhost:3000/api/admin/payouts/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ batchId: "batch-1" }),
      })
    );
    const batchBody = await batchRes.json();
    expect(batchRes.status).toBe(200);
    expect(batchBody.data.updatedPayoutCount).toBe(2);
    expect(batchBody.data.totalAmount).toBe(1750000);
  });

  it("[Skenario 15] Invoice melewati due_date otomatis ditandai OVERDUE oleh runRecurringBillingProcess()", async () => {
    vi.spyOn(prisma.booking, "findMany").mockResolvedValueOnce([]);
    vi.spyOn(prisma.invoice, "findMany").mockResolvedValueOnce([]);
    const overdueUpdateSpy = vi
      .spyOn(prisma.invoice, "updateMany")
      .mockResolvedValueOnce({ count: 3 });

    const summary = await runRecurringBillingProcess(
      new Date("2026-12-20T02:00:00.000Z")
    );

    expect(overdueUpdateSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ status: "PENDING" }),
        data: { status: "OVERDUE" },
      })
    );
    expect(summary.overdueMarked).toBe(3);
  });
});

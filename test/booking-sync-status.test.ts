import { describe, it, expect, vi, beforeEach } from "vitest";
import { GET as handleSyncStatus } from "@/app/api/bookings/[id]/sync-status/route";
import {
  getMidtransTransactionStatus,
  SERVICE_FEE,
} from "@/lib/midtrans";
import { prisma } from "@/lib/prisma";
import * as nextHeaders from "next/headers";
import * as authLib from "@/lib/auth";
import * as adminAuthLib from "@/lib/admin-auth";
import * as fulfillmentLib from "@/lib/payment-fulfillment";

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
  createInAppNotification: vi.fn().mockResolvedValue({ id: "notif-sync-1" }),
}));

function mockCookies(map: Record<string, string | undefined>) {
  (nextHeaders.cookies as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
    get: (name: string) => (map[name] ? { value: map[name] } : undefined),
  });
}

function makeBookingFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: "bkg-sync-1",
    user_id: "user-1",
    property_id: "prop-1",
    room_type_id: "rt-1",
    status: "PENDING",
    is_renewal: false,
    latest_order_id: "bkg-sync-1__m1abc",
    amount: 1000000,
    service_fee: SERVICE_FEE,
    security_deposit: 0,
    payment_method: null,
    paid_at: null,
    student_name: "Budi",
    student_whatsapp: "081234567890",
    move_in_date: new Date("2026-12-20T00:00:00.000Z"),
    property: {
      id: "prop-1",
      name: "Kos Melati",
      owner_id: "owner-1",
      price_per_month: 1000000,
      owner: {
        id: "owner-1",
        name: "Ibu Kos",
        whatsapp_number: "081111111111",
      },
    },
    room_type: {
      id: "rt-1",
      name: "Standar",
      price_per_month: 1000000,
    },
    user: {
      id: "user-1",
      email: "budi@example.com",
    },
    ...overrides,
  };
}

describe("Midtrans Core API Get Status & Sinkronisasi Aktif (PAY-07)", () => {
  const mockServerKey = "SB-Mid-server-pay07-test-key";

  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.MIDTRANS_SERVER_KEY = mockServerKey;
    process.env.NEXT_PUBLIC_MIDTRANS_CLIENT_KEY = "SB-Mid-client-pay07-test";
    process.env.MIDTRANS_IS_PRODUCTION = "false";
    process.env.NEXT_PUBLIC_MIDTRANS_IS_PRODUCTION = "false";

    vi.spyOn(adminAuthLib, "isValidAdminRequest").mockReturnValue(false);
    vi.spyOn(prisma.webhookEvent, "findUnique").mockResolvedValue(null);
    vi.spyOn(prisma.webhookEvent, "create").mockResolvedValue({
      id: "evt-sync-1",
    } as never);
    vi.spyOn(prisma.webhookEvent, "update").mockResolvedValue({
      id: "evt-sync-1",
    } as never);
  });

  describe("1. Helper getMidtransTransactionStatus()", () => {
    it("memanggil endpoint Sandbox /v2/{orderId}/status dengan Basic Auth yang benar", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status_code: "200",
            status_message: "Success, transaction is found",
            order_id: "bkg-1__abc",
            transaction_id: "trx-mid-123",
            transaction_status: "settlement",
            payment_type: "qris",
            gross_amount: "1005000.00",
            settlement_time: "2026-12-15 10:00:00",
          }),
          { status: 200 }
        )
      );

      const res = await getMidtransTransactionStatus("bkg-1__abc");

      expect(res.found).toBe(true);
      expect(res.transactionStatus).toBe("settlement");
      expect(res.transactionId).toBe("trx-mid-123");
      expect(res.paymentType).toBe("qris");
      expect(fetchSpy).toHaveBeenCalledWith(
        "https://api.sandbox.midtrans.com/v2/bkg-1__abc/status",
        expect.objectContaining({
          method: "GET",
          headers: expect.objectContaining({
            Authorization: `Basic ${Buffer.from(`${mockServerKey}:`).toString("base64")}`,
          }),
        })
      );
    });

    it("menggunakan endpoint Production saat MIDTRANS_IS_PRODUCTION=true", async () => {
      process.env.MIDTRANS_SERVER_KEY = "Mid-server-prod-key";
      process.env.NEXT_PUBLIC_MIDTRANS_CLIENT_KEY = "Mid-client-prod-key";
      process.env.MIDTRANS_IS_PRODUCTION = "true";
      process.env.NEXT_PUBLIC_MIDTRANS_IS_PRODUCTION = "true";

      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status_code: "200",
            order_id: "bkg-prod__1",
            transaction_id: "trx-prod-1",
            transaction_status: "pending",
          }),
          { status: 200 }
        )
      );

      const res = await getMidtransTransactionStatus("bkg-prod__1");
      expect(res.found).toBe(true);
      expect(fetchSpy).toHaveBeenCalledWith(
        "https://api.midtrans.com/v2/bkg-prod__1/status",
        expect.anything()
      );
    });

    it("mengembalikan found=false tanpa error saat Midtrans mengembalikan 404", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status_code: "404",
            status_message: "Transaction doesn't exist.",
          }),
          { status: 404 }
        )
      );

      const res = await getMidtransTransactionStatus("bkg-unpaid__1");
      expect(res.found).toBe(false);
      expect(res.statusCode).toBe("404");
    });

    it("melempar error Midtrans Status API Error saat gateway menjawab HTTP 500", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(
          JSON.stringify({ status_message: "Internal gateway error" }),
          { status: 500 }
        )
      );

      await expect(
        getMidtransTransactionStatus("bkg-err__1")
      ).rejects.toThrow("Midtrans Status API Error (500)");
    });
  });

  describe("2. Autentikasi & Otorisasi GET /api/bookings/[id]/sync-status", () => {
    it("menolak 401 jika pemanggil belum login", async () => {
      mockCookies({});
      const req = new Request("http://localhost:3000/api/bookings/bkg-1/sync-status");
      const res = await handleSyncStatus(req, {
        params: Promise.resolve({ id: "bkg-1" }),
      });

      expect(res.status).toBe(401);
    });

    it("menolak 404 jika booking tidak ditemukan", async () => {
      mockCookies({ user_token: "valid-user-jwt" });
      vi.spyOn(authLib, "verifyUserToken").mockResolvedValueOnce({
        userId: "user-1",
      } as never);
      vi.spyOn(prisma.booking, "findUnique").mockResolvedValueOnce(null);

      const req = new Request("http://localhost:3000/api/bookings/missing/sync-status");
      const res = await handleSyncStatus(req, {
        params: Promise.resolve({ id: "missing" }),
      });

      expect(res.status).toBe(404);
    });

    it("menolak 403 (anti-IDOR) jika user bukan pemilik booking atau user_id null", async () => {
      mockCookies({ user_token: "valid-user-jwt" });
      vi.spyOn(authLib, "verifyUserToken").mockResolvedValueOnce({
        userId: "user-intruder",
      } as never);
      vi.spyOn(prisma.booking, "findUnique").mockResolvedValueOnce(
        makeBookingFixture({ user_id: "user-1" }) as never
      );

      const req = new Request("http://localhost:3000/api/bookings/bkg-sync-1/sync-status");
      const res = await handleSyncStatus(req, {
        params: Promise.resolve({ id: "bkg-sync-1" }),
      });

      expect(res.status).toBe(403);
    });

    it("mengizinkan akses untuk mitra pemilik properti dan admin", async () => {
      mockCookies({ partner_token: "valid-partner-jwt" });
      vi.spyOn(authLib, "verifyOwnerToken").mockResolvedValueOnce({
        ownerId: "owner-1",
      } as never);
      vi.spyOn(prisma.booking, "findUnique").mockResolvedValueOnce(
        makeBookingFixture({ status: "PAID" }) as never
      );

      const partnerRes = await handleSyncStatus(
        new Request("http://localhost:3000/api/bookings/bkg-sync-1/sync-status"),
        { params: Promise.resolve({ id: "bkg-sync-1" }) }
      );
      expect(partnerRes.status).toBe(200);

      mockCookies({});
      vi.spyOn(adminAuthLib, "isValidAdminRequest").mockReturnValueOnce(true);
      vi.spyOn(prisma.booking, "findUnique").mockResolvedValueOnce(
        makeBookingFixture({ status: "PAID" }) as never
      );

      const adminRes = await handleSyncStatus(
        new Request("http://localhost:3000/api/bookings/bkg-sync-1/sync-status"),
        { params: Promise.resolve({ id: "bkg-sync-1" }) }
      );
      expect(adminRes.status).toBe(200);
    });
  });

  describe("3. Short-Circuit & Status Belum Dibayar", () => {
    it("mengembalikan 200 OK tanpa memanggil Midtrans jika booking belum punya latest_order_id", async () => {
      mockCookies({ user_token: "valid-user-jwt" });
      vi.spyOn(authLib, "verifyUserToken").mockResolvedValueOnce({
        userId: "user-1",
      } as never);
      vi.spyOn(prisma.booking, "findUnique").mockResolvedValueOnce(
        makeBookingFixture({ latest_order_id: null }) as never
      );
      const fetchSpy = vi.spyOn(globalThis, "fetch");

      const res = await handleSyncStatus(
        new Request("http://localhost:3000/api/bookings/bkg-sync-1/sync-status"),
        { params: Promise.resolve({ id: "bkg-sync-1" }) }
      );
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.success).toBe(true);
      expect(body.synced).toBe(false);
      expect(body.data.status).toBe("PENDING");
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("mengembalikan PENDING (200 OK) tanpa error jika Midtrans menjawab 404 atau pending", async () => {
      mockCookies({ user_token: "valid-user-jwt" });
      vi.spyOn(authLib, "verifyUserToken").mockResolvedValue({
        userId: "user-1",
      } as never);
      vi.spyOn(prisma.booking, "findUnique").mockResolvedValue(
        makeBookingFixture() as never
      );
      const fulfillSpy = vi.spyOn(fulfillmentLib, "fulfillPaidBooking");

      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(
          JSON.stringify({ status_code: "404", status_message: "Not found" }),
          { status: 404 }
        )
      );

      const res404 = await handleSyncStatus(
        new Request("http://localhost:3000/api/bookings/bkg-sync-1/sync-status"),
        { params: Promise.resolve({ id: "bkg-sync-1" }) }
      );
      const body404 = await res404.json();

      expect(res404.status).toBe(200);
      expect(body404.data.status).toBe("PENDING");
      expect(body404.data.midtransStatus).toBe("not_found");
      expect(fulfillSpy).not.toHaveBeenCalled();

      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status_code: "201",
            order_id: "bkg-sync-1__m1abc",
            transaction_id: "trx-pend-1",
            transaction_status: "pending",
            gross_amount: "1005000.00",
          }),
          { status: 200 }
        )
      );

      const resPend = await handleSyncStatus(
        new Request("http://localhost:3000/api/bookings/bkg-sync-1/sync-status"),
        { params: Promise.resolve({ id: "bkg-sync-1" }) }
      );
      const bodyPend = await resPend.json();

      expect(resPend.status).toBe(200);
      expect(bodyPend.synced).toBe(false);
      expect(bodyPend.data.status).toBe("PENDING");
      expect(bodyPend.data.midtransStatus).toBe("pending");
      expect(fulfillSpy).not.toHaveBeenCalled();
    });
  });

  describe("4. Sinkronisasi Lunas (settlement & capture/accept), Keamanan & Race Condition", () => {
    it("mengubah PENDING ke PAID secara idempoten saat Midtrans menjawab settlement", async () => {
      mockCookies({ user_token: "valid-user-jwt" });
      vi.spyOn(authLib, "verifyUserToken").mockResolvedValueOnce({
        userId: "user-1",
      } as never);
      vi.spyOn(prisma.booking, "findUnique").mockResolvedValueOnce(
        makeBookingFixture() as never
      );

      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status_code: "200",
            order_id: "bkg-sync-1__m1abc",
            transaction_id: "trx-settle-1",
            transaction_status: "settlement",
            payment_type: "qris",
            gross_amount: "1005000.00",
            settlement_time: "2026-12-15T12:00:00.000Z",
          }),
          { status: 200 }
        )
      );

      const fulfillSpy = vi
        .spyOn(fulfillmentLib, "fulfillPaidBooking")
        .mockResolvedValueOnce({
          success: true,
          alreadyPaid: false,
          data: { id: "bkg-sync-1", status: "PAID" },
        });

      const res = await handleSyncStatus(
        new Request("http://localhost:3000/api/bookings/bkg-sync-1/sync-status"),
        { params: Promise.resolve({ id: "bkg-sync-1" }) }
      );
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.success).toBe(true);
      expect(body.synced).toBe(true);
      expect(body.data.status).toBe("PAID");
      expect(fulfillSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          bookingId: "bkg-sync-1",
          paymentMethod: "qris",
          paymentGatewayRef: "trx-settle-1",
        })
      );
      // Pastikan existingBooking tidak diteruskan agar status terbaru dibaca dari DB
      expect(
        (fulfillSpy.mock.calls[0]?.[0] as Record<string, unknown>)
          ?.existingBooking
      ).toBeUndefined();
    });

    it("mengonversi settlement_time format WIB Midtrans tanpa offset ke waktu +07:00 yang akurat", async () => {
      mockCookies({ user_token: "valid-user-jwt" });
      vi.spyOn(authLib, "verifyUserToken").mockResolvedValueOnce({
        userId: "user-1",
      } as never);
      vi.spyOn(prisma.booking, "findUnique").mockResolvedValueOnce(
        makeBookingFixture() as never
      );

      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status_code: "200",
            order_id: "bkg-sync-1__m1abc",
            transaction_id: "trx-wib-1",
            transaction_status: "settlement",
            payment_type: "qris",
            gross_amount: "1005000.00",
            settlement_time: "2026-12-15 10:00:00",
          }),
          { status: 200 }
        )
      );

      const fulfillSpy = vi
        .spyOn(fulfillmentLib, "fulfillPaidBooking")
        .mockResolvedValueOnce({
          success: true,
          alreadyPaid: false,
          data: { id: "bkg-sync-1", status: "PAID" },
        });

      const res = await handleSyncStatus(
        new Request("http://localhost:3000/api/bookings/bkg-sync-1/sync-status"),
        { params: Promise.resolve({ id: "bkg-sync-1" }) }
      );
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.data.paidAt).toBe("2026-12-15T03:00:00.000Z");
      expect(fulfillSpy.mock.calls[0]?.[0]?.paidAt?.toISOString()).toBe(
        "2026-12-15T03:00:00.000Z"
      );
    });

    it("menolak 422 jika gross_amount bernilai null saat status Midtrans PAID", async () => {
      mockCookies({ user_token: "valid-user-jwt" });
      vi.spyOn(authLib, "verifyUserToken").mockResolvedValueOnce({
        userId: "user-1",
      } as never);
      vi.spyOn(prisma.booking, "findUnique").mockResolvedValueOnce(
        makeBookingFixture() as never
      );

      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status_code: "200",
            order_id: "bkg-sync-1__m1abc",
            transaction_id: "trx-null-amount",
            transaction_status: "settlement",
            gross_amount: null,
          }),
          { status: 200 }
        )
      );

      const fulfillSpy = vi.spyOn(fulfillmentLib, "fulfillPaidBooking");
      const res = await handleSyncStatus(
        new Request("http://localhost:3000/api/bookings/bkg-sync-1/sync-status"),
        { params: Promise.resolve({ id: "bkg-sync-1" }) }
      );

      expect(res.status).toBe(422);
      expect(fulfillSpy).not.toHaveBeenCalled();
    });

    it("mengubah PENDING ke PAID saat Midtrans menjawab capture + fraud_status accept", async () => {
      mockCookies({ user_token: "valid-user-jwt" });
      vi.spyOn(authLib, "verifyUserToken").mockResolvedValueOnce({
        userId: "user-1",
      } as never);
      vi.spyOn(prisma.booking, "findUnique").mockResolvedValueOnce(
        makeBookingFixture() as never
      );

      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status_code: "200",
            order_id: "bkg-sync-1__m1abc",
            transaction_id: "trx-cap-accept",
            transaction_status: "capture",
            fraud_status: "accept",
            payment_type: "credit_card",
            gross_amount: "1005000.00",
          }),
          { status: 200 }
        )
      );

      const fulfillSpy = vi
        .spyOn(fulfillmentLib, "fulfillPaidBooking")
        .mockResolvedValueOnce({
          success: true,
          alreadyPaid: false,
          data: { id: "bkg-sync-1", status: "PAID" },
        });

      const res = await handleSyncStatus(
        new Request("http://localhost:3000/api/bookings/bkg-sync-1/sync-status"),
        { params: Promise.resolve({ id: "bkg-sync-1" }) }
      );
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.data.status).toBe("PAID");
      expect(fulfillSpy).toHaveBeenCalledTimes(1);
    });

    it("menolak 422 jika gross_amount dari Midtrans tidak cocok dengan tagihan DB", async () => {
      mockCookies({ user_token: "valid-user-jwt" });
      vi.spyOn(authLib, "verifyUserToken").mockResolvedValueOnce({
        userId: "user-1",
      } as never);
      vi.spyOn(prisma.booking, "findUnique").mockResolvedValueOnce(
        makeBookingFixture({ security_deposit: 200000 }) as never
      );

      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status_code: "200",
            order_id: "bkg-sync-1__m1abc",
            transaction_id: "trx-mismatch",
            transaction_status: "settlement",
            gross_amount: "1005000.00", // Kurang deposit Rp 200.000
          }),
          { status: 200 }
        )
      );

      const fulfillSpy = vi.spyOn(fulfillmentLib, "fulfillPaidBooking");
      const res = await handleSyncStatus(
        new Request("http://localhost:3000/api/bookings/bkg-sync-1/sync-status"),
        { params: Promise.resolve({ id: "bkg-sync-1" }) }
      );

      expect(res.status).toBe(422);
      expect(fulfillSpy).not.toHaveBeenCalled();
    });

    it("aman terhadap race condition P2002 jika webhook dan sync-status berjalan bersamaan", async () => {
      mockCookies({ user_token: "valid-user-jwt" });
      vi.spyOn(authLib, "verifyUserToken").mockResolvedValueOnce({
        userId: "user-1",
      } as never);
      vi.spyOn(prisma.booking, "findUnique")
        .mockResolvedValueOnce(makeBookingFixture() as never)
        .mockResolvedValueOnce(makeBookingFixture({ status: "PAID" }) as never);

      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status_code: "200",
            order_id: "bkg-sync-1__m1abc",
            transaction_id: "trx-race-sync",
            transaction_status: "settlement",
            gross_amount: "1005000.00",
          }),
          { status: 200 }
        )
      );

      vi.spyOn(prisma.webhookEvent, "create").mockRejectedValueOnce(
        Object.assign(new Error("Unique violation"), { code: "P2002" })
      );
      const fulfillSpy = vi.spyOn(fulfillmentLib, "fulfillPaidBooking");

      const res = await handleSyncStatus(
        new Request("http://localhost:3000/api/bookings/bkg-sync-1/sync-status"),
        { params: Promise.resolve({ id: "bkg-sync-1" }) }
      );
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.synced).toBe(false);
      expect(body.data.status).toBe("PAID");
      expect(fulfillSpy).not.toHaveBeenCalled();
    });
  });

  describe("5. Sinkronisasi Pembatalan (expire) & Error Gateway (502)", () => {
    it("membatalkan booking awal dan memulihkan stok kamar (+1) saat Midtrans menjawab expire", async () => {
      mockCookies({ user_token: "valid-user-jwt" });
      vi.spyOn(authLib, "verifyUserToken").mockResolvedValueOnce({
        userId: "user-1",
      } as never);
      vi.spyOn(prisma.booking, "findUnique").mockResolvedValueOnce(
        makeBookingFixture({ is_renewal: false }) as never
      );

      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status_code: "202",
            order_id: "bkg-sync-1__m1abc",
            transaction_id: "trx-exp-1",
            transaction_status: "expire",
            gross_amount: "1005000.00",
          }),
          { status: 200 }
        )
      );

      const bookingUpdateManySpy = vi.fn().mockResolvedValue({ count: 1 });
      const propUpdateSpy = vi.fn().mockResolvedValue({});
      const rtUpdateSpy = vi.fn().mockResolvedValue({});

      vi.spyOn(prisma, "$transaction").mockImplementationOnce(
        (async (cb: (tx: Record<string, unknown>) => Promise<unknown>) => {
          return cb({
            booking: {
              updateMany: bookingUpdateManySpy,
            },
            property: { update: propUpdateSpy },
            roomType: { update: rtUpdateSpy },
            magicLink: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
          });
        }) as never
      );

      const res = await handleSyncStatus(
        new Request("http://localhost:3000/api/bookings/bkg-sync-1/sync-status"),
        { params: Promise.resolve({ id: "bkg-sync-1" }) }
      );
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.synced).toBe(true);
      expect(body.data.status).toBe("CANCELLED");
      expect(bookingUpdateManySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id: "bkg-sync-1",
            status: "PENDING",
            latest_order_id: "bkg-sync-1__m1abc",
          },
        })
      );
      expect(propUpdateSpy).toHaveBeenCalledTimes(1);
      expect(rtUpdateSpy).toHaveBeenCalledTimes(1);
    });

    it("mengembalikan status aktual DB (PAID) jika cancelCount === 0 akibat race condition", async () => {
      mockCookies({ user_token: "valid-user-jwt" });
      vi.spyOn(authLib, "verifyUserToken").mockResolvedValueOnce({
        userId: "user-1",
      } as never);
      vi.spyOn(prisma.booking, "findUnique")
        .mockResolvedValueOnce(makeBookingFixture() as never)
        .mockResolvedValueOnce(makeBookingFixture({ status: "PAID" }) as never);

      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status_code: "202",
            order_id: "bkg-sync-1__m1abc",
            transaction_id: "trx-exp-race",
            transaction_status: "expire",
            gross_amount: "1005000.00",
          }),
          { status: 200 }
        )
      );

      vi.spyOn(prisma, "$transaction").mockImplementationOnce(
        (async (cb: (tx: Record<string, unknown>) => Promise<unknown>) => {
          return cb({
            booking: {
              updateMany: vi.fn().mockResolvedValue({ count: 0 }),
            },
          });
        }) as never
      );

      const res = await handleSyncStatus(
        new Request("http://localhost:3000/api/bookings/bkg-sync-1/sync-status"),
        { params: Promise.resolve({ id: "bkg-sync-1" }) }
      );
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.synced).toBe(false);
      expect(body.data.status).toBe("PAID");
    });

    it("tidak memulihkan stok kamar saat expire terjadi pada booking perpanjangan (is_renewal: true)", async () => {
      mockCookies({ user_token: "valid-user-jwt" });
      vi.spyOn(authLib, "verifyUserToken").mockResolvedValueOnce({
        userId: "user-1",
      } as never);
      vi.spyOn(prisma.booking, "findUnique").mockResolvedValueOnce(
        makeBookingFixture({ is_renewal: true }) as never
      );

      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status_code: "202",
            order_id: "bkg-sync-1__m1abc",
            transaction_id: "trx-exp-renew",
            transaction_status: "expire",
            gross_amount: "1005000.00",
          }),
          { status: 200 }
        )
      );

      const propUpdateSpy = vi.fn();
      const rtUpdateSpy = vi.fn();

      vi.spyOn(prisma, "$transaction").mockImplementationOnce(
        (async (cb: (tx: Record<string, unknown>) => Promise<unknown>) => {
          return cb({
            booking: {
              updateMany: vi.fn().mockResolvedValue({ count: 1 }),
            },
            property: { update: propUpdateSpy },
            roomType: { update: rtUpdateSpy },
            magicLink: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
          });
        }) as never
      );

      const res = await handleSyncStatus(
        new Request("http://localhost:3000/api/bookings/bkg-sync-1/sync-status"),
        { params: Promise.resolve({ id: "bkg-sync-1" }) }
      );
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.data.status).toBe("CANCELLED");
      expect(propUpdateSpy).not.toHaveBeenCalled();
      expect(rtUpdateSpy).not.toHaveBeenCalled();
    });

    it("mengembalikan 502 dengan pesan aman saat Midtrans API gagal dihubungi", async () => {
      mockCookies({ user_token: "valid-user-jwt" });
      vi.spyOn(authLib, "verifyUserToken").mockResolvedValueOnce({
        userId: "user-1",
      } as never);
      vi.spyOn(prisma.booking, "findUnique").mockResolvedValueOnce(
        makeBookingFixture() as never
      );

      vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(
        new TypeError("fetch failed")
      );

      const res = await handleSyncStatus(
        new Request("http://localhost:3000/api/bookings/bkg-sync-1/sync-status"),
        { params: Promise.resolve({ id: "bkg-sync-1" }) }
      );
      const body = await res.json();

      expect(res.status).toBe(502);
      expect(body.success).toBe(false);
      expect(body.error).not.toContain(mockServerKey);
    });
  });
});

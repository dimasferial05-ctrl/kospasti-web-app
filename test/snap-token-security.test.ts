import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { POST as handleSnapToken } from "@/app/api/bookings/[id]/snap-token/route";
import { prisma } from "@/lib/prisma";
import * as nextHeaders from "next/headers";
import * as authLib from "@/lib/auth";

vi.mock("next/headers", () => ({
  cookies: vi.fn(),
}));

describe("Keamanan POST /api/bookings/[id]/snap-token (#466 - PAY-04)", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.MIDTRANS_SERVER_KEY = "SB-Mid-server-test-key-466";
    process.env.NEXT_PUBLIC_MIDTRANS_CLIENT_KEY = "SB-Mid-client-test-key-466";
    process.env.MIDTRANS_IS_PRODUCTION = "false";
    process.env.NEXT_PUBLIC_MIDTRANS_IS_PRODUCTION = "false";
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  function mockAuthenticatedUser(userId: string) {
    (nextHeaders.cookies as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      get: vi.fn().mockReturnValue({ value: "valid-user-token" }),
    });
    vi.spyOn(authLib, "verifyUserToken").mockResolvedValueOnce({
      userId,
      email: "student@example.com",
    } as unknown as never);
  }

  describe("1. Autentikasi (401 Unauthorized)", () => {
    it("menolak 401 jika cookie user_token tidak disertakan", async () => {
      (nextHeaders.cookies as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        get: vi.fn().mockReturnValue(undefined),
      });

      const req = new Request("http://localhost:3000/api/bookings/bkg-1/snap-token", {
        method: "POST",
      });
      const res = await handleSnapToken(req, { params: Promise.resolve({ id: "bkg-1" }) });
      expect(res.status).toBe(401);
    });

    it("menolak 401 jika token user tidak valid atau kedaluwarsa", async () => {
      (nextHeaders.cookies as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        get: vi.fn().mockReturnValue({ value: "tampered-token" }),
      });
      vi.spyOn(authLib, "verifyUserToken").mockResolvedValueOnce(null);

      const req = new Request("http://localhost:3000/api/bookings/bkg-1/snap-token", {
        method: "POST",
      });
      const res = await handleSnapToken(req, { params: Promise.resolve({ id: "bkg-1" }) });
      expect(res.status).toBe(401);
    });
  });

  describe("2. Otorisasi Anti-IDOR (403 Forbidden)", () => {
    it("menolak 403 jika booking dimiliki oleh user berbeda", async () => {
      mockAuthenticatedUser("user-attacker");
      vi.spyOn(prisma.booking, "findUnique").mockResolvedValueOnce({
        id: "bkg-owned-by-other",
        user_id: "user-legit-owner",
        status: "PENDING",
      } as unknown as never);

      const req = new Request("http://localhost:3000/api/bookings/bkg-owned-by-other/snap-token", {
        method: "POST",
      });
      const res = await handleSnapToken(req, {
        params: Promise.resolve({ id: "bkg-owned-by-other" }),
      });
      const data = await res.json();

      expect(res.status).toBe(403);
      expect(data.success).toBe(false);
    });

    it("menolak 403 jika booking.user_id bernilai null (menutup celah IDOR data legacy)", async () => {
      mockAuthenticatedUser("user-attacker");
      vi.spyOn(prisma.booking, "findUnique").mockResolvedValueOnce({
        id: "bkg-null-user",
        user_id: null,
        status: "PENDING",
      } as unknown as never);

      const req = new Request("http://localhost:3000/api/bookings/bkg-null-user/snap-token", {
        method: "POST",
      });
      const res = await handleSnapToken(req, {
        params: Promise.resolve({ id: "bkg-null-user" }),
      });
      const data = await res.json();

      expect(res.status).toBe(403);
      expect(data.success).toBe(false);
    });
  });

  describe("3. Validasi Status Booking (Hanya PENDING yang Diizinkan)", () => {
    it.each(["PAID", "COMPLETED", "CANCELLED", "APPROVED", "REJECTED"])(
      "menolak 400 jika status booking adalah %s",
      async (status) => {
        mockAuthenticatedUser("user-1");
        vi.spyOn(prisma.booking, "findUnique").mockResolvedValueOnce({
          id: "bkg-status-test",
          user_id: "user-1",
          status,
        } as unknown as never);

        const req = new Request("http://localhost:3000/api/bookings/bkg-status-test/snap-token", {
          method: "POST",
        });
        const res = await handleSnapToken(req, {
          params: Promise.resolve({ id: "bkg-status-test" }),
        });

        expect(res.status).toBe(400);
      }
    );
  });

  describe("4. Anti Manipulasi Harga & Penyimpanan latest_order_id", () => {
    it("mengabaikan nominal dari request body, menghitung di server, dan menyimpan latest_order_id ke Booking", async () => {
      mockAuthenticatedUser("user-1");

      vi.spyOn(prisma.booking, "findUnique").mockResolvedValueOnce({
        id: "bkg-valid-1",
        user_id: "user-1",
        property_id: "prop-1",
        status: "PENDING",
        is_renewal: false,
        amount: 850000,
        service_fee: 5000,
        security_deposit: 150000,
        student_name: "Dimas Ferial",
        student_whatsapp: "081234567890",
        property: { id: "prop-1", name: "Kos Mawar", price_per_month: 850000 },
        room_type: { id: "rt-1", name: "Kamar AC", price_per_month: 850000 },
        user: { id: "user-1", email: "dimas@example.com" },
      } as unknown as never);

      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            token: "snap-token-abc123",
            redirect_url: "https://app.sandbox.midtrans.com/snap/v4/redirection/snap-token-abc123",
          }),
          { status: 201, headers: { "Content-Type": "application/json" } }
        )
      );

      const updateSpy = vi
        .spyOn(prisma.booking, "update")
        .mockResolvedValueOnce({ id: "bkg-valid-1" } as unknown as never);

      // Kirim body manipulatif mencoba mengubah harga menjadi Rp 1
      const req = new Request("http://localhost:3000/api/bookings/bkg-valid-1/snap-token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          amount: 100,
          gross_amount: 1,
          service_fee: 0,
          security_deposit: 0,
        }),
      });

      const res = await handleSnapToken(req, {
        params: Promise.resolve({ id: "bkg-valid-1" }),
      });
      const data = await res.json();

      expect(res.status).toBe(200);
      expect(data.success).toBe(true);
      expect(data.token).toBe("snap-token-abc123");
      expect(data.orderId).toMatch(/^bkg-valid-1__[a-z0-9]+$/);

      // Verifikasi payload yang dikirim ke Midtrans memakai kalkulasi server (850.000 + 5.000 + 150.000 = 1.005.000)
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const midtransReqInit = fetchSpy.mock.calls[0][1] as RequestInit;
      const midtransPayload = JSON.parse(String(midtransReqInit.body));
      expect(midtransPayload.transaction_details.gross_amount).toBe(1005000);
      expect(midtransPayload.transaction_details.order_id).toBe(data.orderId);

      const itemSum = midtransPayload.item_details.reduce(
        (acc: number, item: { price: number; quantity: number }) => acc + item.price * item.quantity,
        0
      );
      expect(itemSum).toBe(midtransPayload.transaction_details.gross_amount);

      // Verifikasi latest_order_id dan snapshot komisi tersimpan di Booking
      expect(updateSpy).toHaveBeenCalledWith({
        where: { id: "bkg-valid-1" },
        data: {
          snap_token: "snap-token-abc123",
          latest_order_id: data.orderId,
          amount: 850000,
          service_fee: 5000,
          commission_rate: 0.05,
          commission_amount: 42500,
          net_owner_amount: 807500,
        },
      });
    });
  });
});

import { describe, it, expect, vi, beforeEach } from "vitest";
import { fulfillPaidBooking } from "@/lib/payment-fulfillment";
import {
  ESCROW_GRACE_PERIOD_MS,
  isEscrowGracePeriodElapsed,
  processReadyPayouts,
} from "@/lib/payout-processor";
import { POST as submitDispute } from "@/app/api/user/bookings/[id]/dispute/route";
import { prisma } from "@/lib/prisma";
import * as nextHeaders from "next/headers";
import * as authLib from "@/lib/auth";
import * as notificationsLib from "@/lib/notifications";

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
}));

describe("Alur Escrow 12 Jam: fulfillPaidBooking vs processReadyPayouts (PAY-08)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(prisma.magicLink, "updateMany").mockResolvedValue({ count: 0 });
    vi.spyOn(prisma.magicLink, "create").mockResolvedValue({
      id: "ml-1",
      token: "tok-1",
    } as never);
  });

  describe("1. AC #1: Tidak ada Payout dibuat saat booking baru lunas (PAID)", () => {
    it("fulfillPaidBooking menyimpan snapshot komisi 5% di Booking tetapi TIDAK membuat record Payout", async () => {
      const mockPendingBooking = {
        id: "bkg-escrow-paid-1",
        status: "PENDING",
        is_renewal: false,
        amount: 1000000,
        service_fee: 5000,
        property_id: "prop-1",
        room_type_id: "rt-1",
        user_id: "user-1",
        student_name: "Dimas",
        student_whatsapp: "081234567890",
        move_in_date: new Date("2026-12-20T00:00:00.000Z"),
        property: {
          id: "prop-1",
          name: "Kos Mawar",
          available_rooms: 3,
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
          available_rooms: 2,
        },
        user: { email: "dimas@example.com" },
      };

      const bookingUpdateSpy = vi.fn().mockResolvedValue({
        ...mockPendingBooking,
        status: "PAID",
      });
      const payoutUpsertSpy = vi.fn();
      const payoutCreateSpy = vi.fn();

      vi.spyOn(prisma.booking, "findUnique").mockResolvedValueOnce(
        mockPendingBooking as never
      );
      vi.spyOn(prisma, "$transaction").mockImplementationOnce(
        (async (cb: (tx: Record<string, unknown>) => Promise<unknown>) => {
          return cb({
            booking: { update: bookingUpdateSpy },
            property: { update: vi.fn() },
            roomType: { update: vi.fn() },
            payout: { upsert: payoutUpsertSpy, create: payoutCreateSpy },
          });
        }) as never
      );

      const res = await fulfillPaidBooking({
        bookingId: "bkg-escrow-paid-1",
        paymentMethod: "qris",
        paymentGatewayRef: "trx-paid-1",
      });

      expect(res.success).toBe(true);
      expect(bookingUpdateSpy).toHaveBeenCalledWith({
        where: { id: "bkg-escrow-paid-1" },
        data: expect.objectContaining({
          status: "PAID",
          commission_rate: 0.05,
          commission_amount: 50000,
          net_owner_amount: 950000,
        }),
      });
      expect(payoutUpsertSpy).not.toHaveBeenCalled();
      expect(payoutCreateSpy).not.toHaveBeenCalled();
    });
  });

  describe("2. AC #2: Perlindungan Grace Period 12 Jam & DISPUTED", () => {
    it("isEscrowGracePeriodElapsed mengembalikan false sebelum 12 jam dan true tepat pada/setelah 12 jam", () => {
      const checkin = new Date("2026-12-15T00:00:00.000Z");
      const before12h = new Date(
        checkin.getTime() + ESCROW_GRACE_PERIOD_MS - 60_000
      );
      const exact12h = new Date(checkin.getTime() + ESCROW_GRACE_PERIOD_MS);

      expect(isEscrowGracePeriodElapsed(null, exact12h)).toBe(false);
      expect(isEscrowGracePeriodElapsed(checkin, before12h)).toBe(false);
      expect(isEscrowGracePeriodElapsed(checkin, exact12h)).toBe(true);
    });

    it("processReadyPayouts melewati booking DISPUTED dan booking yang check-in < 12 jam", async () => {
      const refDate = new Date("2026-12-15T18:00:00.000Z");
      const sixHoursAgo = new Date(refDate.getTime() - 6 * 60 * 60 * 1000);
      const fifteenHoursAgo = new Date(refDate.getTime() - 15 * 60 * 60 * 1000);

      vi.spyOn(prisma.booking, "findMany").mockResolvedValueOnce([
        {
          id: "bkg-disputed-1",
          status: "DISPUTED",
          checkin_confirmed_at: fifteenHoursAgo,
          amount: 1000000,
          property: { owner_id: "owner-1", name: "Kos A", owner: {} },
        },
        {
          id: "bkg-too-early-1",
          status: "COMPLETED",
          checkin_confirmed_at: sixHoursAgo,
          amount: 1000000,
          property: { owner_id: "owner-1", name: "Kos A", owner: {} },
        },
      ] as never);

      const txSpy = vi.spyOn(prisma, "$transaction");
      const count = await processReadyPayouts(refDate);

      expect(count).toBe(0);
      expect(txSpy).not.toHaveBeenCalled();
    });

    it("mencegah race condition: tidak membuat Payout jika updateMany atomik mengembalikan count 0 (baru di-dispute)", async () => {
      const refDate = new Date("2026-12-15T18:00:00.000Z");
      const fifteenHoursAgo = new Date(refDate.getTime() - 15 * 60 * 60 * 1000);

      vi.spyOn(prisma.booking, "findMany").mockResolvedValueOnce([
        {
          id: "bkg-race-dispute",
          status: "COMPLETED",
          checkin_confirmed_at: fifteenHoursAgo,
          amount: 1000000,
          is_renewal: false,
          student_name: "Budi",
          property: {
            owner_id: "owner-1",
            name: "Kos Mawar",
            owner: {
              id: "owner-1",
              name: "Ibu Kos",
              whatsapp_number: "081111111111",
            },
          },
        },
      ] as never);

      const payoutCreateSpy = vi.fn();
      const notifySpy = vi.spyOn(notificationsLib, "notifyEscrowReleased");

      vi.spyOn(prisma, "$transaction").mockImplementationOnce(
        (async (cb: (tx: Record<string, unknown>) => Promise<unknown>) => {
          return cb({
            booking: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
            payout: { create: payoutCreateSpy },
          });
        }) as never
      );

      const count = await processReadyPayouts(refDate);

      expect(count).toBe(0);
      expect(payoutCreateSpy).not.toHaveBeenCalled();
      expect(notifySpy).not.toHaveBeenCalled();
    });

    it("endpoint POST /api/user/bookings/[id]/dispute menolak 409 jika status booking sudah bukan COMPLETED", async () => {
      (
        nextHeaders.cookies as unknown as ReturnType<typeof vi.fn>
      ).mockResolvedValueOnce({
        get: () => ({ value: "valid-user-jwt" }),
      });
      vi.spyOn(authLib, "verifyUserToken").mockResolvedValueOnce({
        userId: "user-1",
        name: "Budi",
        email: "budi@example.com",
      } as never);
      vi.spyOn(prisma.booking, "findUnique").mockResolvedValueOnce({
        id: "bkg-disp-race",
        user_id: "user-1",
        status: "COMPLETED",
        checkin_confirmed_at: new Date(Date.now() - 2 * 60 * 60 * 1000),
        property: { name: "Kos Melati" },
      } as never);
      vi.spyOn(prisma.booking, "updateMany").mockResolvedValueOnce({
        count: 0,
      } as never);

      const req = new Request(
        "http://localhost:3000/api/user/bookings/bkg-disp-race/dispute",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ reason: "AC tidak dingin" }),
        }
      );
      const res = await submitDispute(req, {
        params: Promise.resolve({ id: "bkg-disp-race" }),
      });

      expect(res.status).toBe(409);
    });
  });

  describe("3. AC #3: Pelepasan Escrow >= 12 Jam dengan Nominal Bersih 95% / 100%", () => {
    it("membuat Payout PAYOUT_PENDING dengan nominal bersih 95% untuk booking awal setelah > 12 jam", async () => {
      const refDate = new Date("2026-12-15T18:00:00.000Z");
      const thirteenHoursAgo = new Date(refDate.getTime() - 13 * 60 * 60 * 1000);

      vi.spyOn(prisma.booking, "findMany").mockResolvedValueOnce([
        {
          id: "bkg-release-initial",
          status: "COMPLETED",
          checkin_confirmed_at: thirteenHoursAgo,
          amount: 1000000,
          is_renewal: false,
          student_name: "Siti",
          property: {
            owner_id: "owner-1",
            name: "Kos Anggrek",
            owner: {
              id: "owner-1",
              name: "Pak Budi",
              whatsapp_number: "081234567890",
            },
          },
          room_type: null,
        },
      ] as never);

      const bookingUpdateManySpy = vi.fn().mockResolvedValue({ count: 1 });
      const payoutCreateSpy = vi.fn().mockResolvedValue({ id: "payout-1" });
      const notifySpy = vi.spyOn(notificationsLib, "notifyEscrowReleased");

      vi.spyOn(prisma, "$transaction").mockImplementationOnce(
        (async (cb: (tx: Record<string, unknown>) => Promise<unknown>) => {
          return cb({
            booking: { updateMany: bookingUpdateManySpy },
            payout: { create: payoutCreateSpy },
          });
        }) as never
      );

      const count = await processReadyPayouts(refDate);

      expect(count).toBe(1);
      expect(bookingUpdateManySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id: "bkg-release-initial",
            status: "COMPLETED",
            checkin_confirmed_at: {
              lte: new Date(refDate.getTime() - ESCROW_GRACE_PERIOD_MS),
            },
          },
          data: expect.objectContaining({
            status: "PAYOUT_PENDING",
            commission_rate: 0.05,
            commission_amount: 50000,
            net_owner_amount: 950000,
          }),
        })
      );
      expect(payoutCreateSpy).toHaveBeenCalledWith({
        data: {
          booking_id: "bkg-release-initial",
          owner_id: "owner-1",
          payout_type: "INITIAL_BOOKING",
          amount: 950000,
          gross_amount: 1000000,
          platform_fee: 50000,
          net_amount: 950000,
          status: "PAYOUT_PENDING",
        },
      });
      expect(notifySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          amount: 950000,
          ownerId: "owner-1",
        })
      );
    });

    it("membuat Payout PAYOUT_PENDING dengan nominal bersih 100% (komisi 0%) untuk perpanjangan (is_renewal: true)", async () => {
      const refDate = new Date("2026-12-15T18:00:00.000Z");
      const thirteenHoursAgo = new Date(refDate.getTime() - 13 * 60 * 60 * 1000);

      vi.spyOn(prisma.booking, "findMany").mockResolvedValueOnce([
        {
          id: "bkg-release-renewal",
          status: "COMPLETED",
          checkin_confirmed_at: thirteenHoursAgo,
          amount: 850000,
          is_renewal: true,
          student_name: "Siti",
          property: {
            owner_id: "owner-1",
            name: "Kos Anggrek",
            owner: {
              id: "owner-1",
              name: "Pak Budi",
              whatsapp_number: "081234567890",
            },
          },
          room_type: null,
        },
      ] as never);

      const payoutCreateSpy = vi.fn().mockResolvedValue({ id: "payout-2" });

      vi.spyOn(prisma, "$transaction").mockImplementationOnce(
        (async (cb: (tx: Record<string, unknown>) => Promise<unknown>) => {
          return cb({
            booking: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
            payout: { create: payoutCreateSpy },
          });
        }) as never
      );

      const count = await processReadyPayouts(refDate);

      expect(count).toBe(1);
      expect(payoutCreateSpy).toHaveBeenCalledWith({
        data: {
          booking_id: "bkg-release-renewal",
          owner_id: "owner-1",
          payout_type: "MONTHLY_RENEWAL",
          amount: 850000,
          gross_amount: 850000,
          platform_fee: 0,
          net_amount: 850000,
          status: "PAYOUT_PENDING",
        },
      });
    });
  });
});

import { prisma } from "@/lib/prisma";
import { notifyEscrowReleased } from "@/lib/notifications";
import {
  calculatePlatformCommission,
  INITIAL_COMMISSION_RATE,
  RENEWAL_COMMISSION_RATE,
} from "@/lib/midtrans";

export const ESCROW_GRACE_PERIOD_MS = 12 * 60 * 60 * 1000;

export function isEscrowGracePeriodElapsed(
  checkinConfirmedAt: Date | string | null | undefined,
  referenceDate: Date = new Date()
): boolean {
  if (!checkinConfirmedAt) return false;
  const checkinDate =
    checkinConfirmedAt instanceof Date
      ? checkinConfirmedAt
      : new Date(checkinConfirmedAt);
  if (isNaN(checkinDate.getTime())) return false;
  return (
    referenceDate.getTime() >= checkinDate.getTime() + ESCROW_GRACE_PERIOD_MS
  );
}

/**
 * Lazy evaluation processor untuk grace period payout (12 jam setelah check-in dikonfirmasi).
 * Dijalankan secara otomatis saat panel admin payout diakses atau via cron job booking lifecycle.
 */
export async function processReadyPayouts(
  referenceDate: Date = new Date()
): Promise<number> {
  const twelveHoursAgo = new Date(
    referenceDate.getTime() - ESCROW_GRACE_PERIOD_MS
  );

  // Cari booking COMPLETED yang grace period-nya (12 jam) sudah habis dan belum memiliki record Payout
  const readyBookings = await prisma.booking.findMany({
    where: {
      status: "COMPLETED",
      checkin_confirmed_at: { not: null, lte: twelveHoursAgo },
      payout: null,
    },
    include: {
      property: {
        include: { owner: true },
      },
      room_type: true,
    },
  });

  // Buat Payout record untuk setiap booking yang siap
  let processedCount = 0;
  for (const booking of readyBookings) {
    try {
      // Guard defensif: tolak status selain COMPLETED (mis. DISPUTED) atau check-in < 12 jam
      if (booking.status !== "COMPLETED") {
        continue;
      }
      if (!isEscrowGracePeriodElapsed(booking.checkin_confirmed_at, referenceDate)) {
        continue;
      }
      if (!booking.property?.owner_id) {
        continue;
      }

      const rawRent =
        booking.amount > 0
          ? booking.amount
          : booking.room_type?.price_per_month ||
            booking.property?.price_per_month ||
            0;

      const isRenewal = Boolean(booking.is_renewal);
      const effectiveRate = isRenewal
        ? RENEWAL_COMMISSION_RATE
        : typeof booking.commission_rate === "number"
        ? booking.commission_rate
        : INITIAL_COMMISSION_RATE;
      const commission = calculatePlatformCommission(rawRent, effectiveRate);
      const payoutType = isRenewal ? "MONTHLY_RENEWAL" : "INITIAL_BOOKING";
      const payoutAmount = commission.netAmount;

      const released = await prisma.$transaction(async (tx) => {
        // Klaim atomik: hanya transisi jika status di DB MASIH COMPLETED dan grace period 12 jam sudah habis
        const claimed = await tx.booking.updateMany({
          where: {
            id: booking.id,
            status: "COMPLETED",
            checkin_confirmed_at: { lte: twelveHoursAgo },
          },
          data: {
            status: "PAYOUT_PENDING",
            ...(booking.amount === 0 && rawRent > 0 ? { amount: rawRent } : {}),
            commission_rate: effectiveRate,
            commission_amount: commission.platformFee,
            net_owner_amount: commission.netAmount,
          },
        });

        if (claimed.count === 0) {
          return false;
        }

        await tx.payout.create({
          data: {
            booking_id: booking.id,
            owner_id: booking.property.owner_id,
            payout_type: payoutType,
            amount: commission.netAmount,
            gross_amount: commission.grossAmount,
            platform_fee: commission.platformFee,
            net_amount: commission.netAmount,
            status: "PAYOUT_PENDING",
          },
        });

        return true;
      });

      if (!released) {
        continue;
      }

      processedCount++;

      // Beritahu mitra bahwa dana escrow telah dilepaskan dan siap dicairkan
      try {
        if (booking.property?.owner) {
          await notifyEscrowReleased({
            ownerName: booking.property.owner.name,
            ownerWhatsapp: booking.property.owner.whatsapp_number,
            tenantName: booking.student_name,
            propertyName: booking.property.name,
            amount: payoutAmount,
            ownerId: booking.property.owner.id,
          });
        }
      } catch (notifyErr) {
        console.error(
          `[PAYOUT PROCESSOR] Gagal kirim notifikasi escrow ke owner ${booking.property?.owner_id}:`,
          notifyErr
        );
      }
    } catch (itemErr) {
      console.error(
        `[PAYOUT PROCESSOR] Gagal memproses booking ${booking.id}:`,
        itemErr
      );
    }
  }

  return processedCount;
}

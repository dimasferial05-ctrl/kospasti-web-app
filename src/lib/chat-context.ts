import { prisma } from "@/lib/prisma";
import { PAID_CONFIRMED_STATUSES } from "@/lib/booking-statuses";

export const VERIFIED_TENANT_BOOKING_STATUSES = [
  ...PAID_CONFIRMED_STATUSES,
  "COMPLETED",
  "PAYOUT_PENDING",
  "PAYOUT_PAID",
];

export interface ChatBookingContext {
  id: string;
  status: string;
  move_in_date: Date | string;
  room_type_name: string | null;
  room_unit_number: string | null;
  room_unit_floor: number | null;
}

export type ChatTier = "VERIFIED_TENANT" | "PRE_BOOKING_INQUIRY";

/**
 * Mengambil konteks booking terverifikasi/aktif antara penyewa (userId) dan properti (propertyId)
 * untuk menampilkan informasi kamar/status di header chat dan membedakan tier obrolan.
 */
export async function getBookingContextForRoom(
  userId: string,
  propertyId: string,
  bookingId?: string | null
): Promise<ChatBookingContext | null> {
  try {
    const bookingModel = (prisma as unknown as { booking?: typeof prisma.booking }).booking;
    if (!bookingModel || typeof bookingModel.findFirst !== "function") {
      return null;
    }

    const booking = await bookingModel.findFirst({
      where: {
        ...(bookingId ? { id: bookingId } : {}),
        user_id: userId,
        property_id: propertyId,
        status: { in: VERIFIED_TENANT_BOOKING_STATUSES },
      },
      orderBy: { created_at: "desc" },
      select: {
        id: true,
        status: true,
        move_in_date: true,
        room_type: {
          select: { name: true },
        },
        room_unit: {
          select: {
            unit_number: true,
            floor: true,
          },
        },
      },
    });

    if (!booking) {
      return null;
    }

    return {
      id: booking.id,
      status: booking.status,
      move_in_date: booking.move_in_date,
      room_type_name: booking.room_type?.name ?? null,
      room_unit_number: booking.room_unit?.unit_number ?? null,
      room_unit_floor: booking.room_unit?.floor ?? null,
    };
  } catch (error) {
    console.warn("[CHAT CONTEXT] Gagal memuat konteks booking:", error);
    return null;
  }
}

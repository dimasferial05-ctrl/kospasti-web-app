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

/**
 * Batch-fetch konteks booking terverifikasi untuk banyak ChatRoom dalam satu query DB
 * (menghindari masalah N+1 query pada GET /api/chat/rooms).
 */
export async function getBookingContextsForRooms(
  rooms: Array<{ id: string; user_id: string; property_id: string; booking_id?: string | null }>
): Promise<Map<string, ChatBookingContext>> {
  const result = new Map<string, ChatBookingContext>();
  if (rooms.length === 0) return result;

  try {
    const bookingModel = (prisma as unknown as { booking?: typeof prisma.booking }).booking;
    if (!bookingModel || typeof bookingModel.findMany !== "function") {
      return result;
    }

    const userIds = Array.from(new Set(rooms.map((r) => r.user_id)));
    const propertyIds = Array.from(new Set(rooms.map((r) => r.property_id)));

    const bookings = await bookingModel.findMany({
      where: {
        user_id: { in: userIds },
        property_id: { in: propertyIds },
        status: { in: VERIFIED_TENANT_BOOKING_STATUSES },
      },
      orderBy: { created_at: "desc" },
      select: {
        id: true,
        user_id: true,
        property_id: true,
        status: true,
        move_in_date: true,
        room_type: { select: { name: true } },
        room_unit: { select: { unit_number: true, floor: true } },
      },
    });

    const byBookingId = new Map<string, (typeof bookings)[number]>();
    const byUserProp = new Map<string, (typeof bookings)[number]>();

    for (const b of bookings) {
      byBookingId.set(b.id, b);
      const pairKey = `${b.user_id}:${b.property_id}`;
      if (!byUserProp.has(pairKey)) {
        byUserProp.set(pairKey, b);
      }
    }

    for (const room of rooms) {
      const matched =
        (room.booking_id ? byBookingId.get(room.booking_id) : undefined) ??
        byUserProp.get(`${room.user_id}:${room.property_id}`);

      if (matched) {
        result.set(room.id, {
          id: matched.id,
          status: matched.status,
          move_in_date: matched.move_in_date,
          room_type_name: matched.room_type?.name ?? null,
          room_unit_number: matched.room_unit?.unit_number ?? null,
          room_unit_floor: matched.room_unit?.floor ?? null,
        });
      }
    }

    return result;
  } catch (error) {
    console.warn("[CHAT CONTEXT] Gagal memuat batch konteks booking:", error);
    return result;
  }
}

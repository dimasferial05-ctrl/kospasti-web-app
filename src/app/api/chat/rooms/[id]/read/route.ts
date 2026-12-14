import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getChatActorFromRequest } from "@/lib/chat-auth";

/**
 * PATCH /api/chat/rooms/[id]/read
 * Menandai pesan lawan bicara sebagai sudah dibaca (`is_read = true`, `read_at = now`)
 * dan mereset unread counter di ChatRoom. Pembaruan ini memicu Postgres Changes UPDATE
 * secara real-time ke pengirim (Real-Time Read Receipts).
 */
export async function PATCH(
  request: NextRequest,
  props: { params: Promise<{ id: string }> }
) {
  try {
    const roleParam = request.nextUrl.searchParams.get("role")?.toUpperCase();
    const preferredRole =
      roleParam === "USER" || roleParam === "OWNER" ? roleParam : undefined;

    const actor = await getChatActorFromRequest(request, preferredRole);
    if (!actor) {
      return NextResponse.json(
        { success: false, error: "Unauthorized: Silakan login terlebih dahulu." },
        { status: 401 }
      );
    }

    const { id: roomId } = await props.params;

    const room = await prisma.chatRoom.findUnique({
      where: { id: roomId },
      select: {
        id: true,
        user_id: true,
        owner_id: true,
        user_unread_count: true,
        owner_unread_count: true,
      },
    });

    if (!room) {
      return NextResponse.json(
        { success: false, error: "Ruang obrolan tidak ditemukan." },
        { status: 404 }
      );
    }

    const isUserParticipant = actor.type === "USER" && room.user_id === actor.id;
    const isOwnerParticipant = actor.type === "OWNER" && room.owner_id === actor.id;

    if (!isUserParticipant && !isOwnerParticipant) {
      return NextResponse.json(
        { success: false, error: "Forbidden: Anda tidak memiliki akses ke ruang obrolan ini." },
        { status: 403 }
      );
    }

    const now = new Date();
    const opponentType = isUserParticipant ? "OWNER" : "USER";

    const [updateResult] = await prisma.$transaction([
      prisma.chatMessage.updateMany({
        where: {
          room_id: roomId,
          sender_type: opponentType,
          is_read: false,
        },
        data: {
          is_read: true,
          read_at: now,
        },
      }),
      prisma.chatRoom.update({
        where: { id: roomId },
        data: isUserParticipant
          ? { user_unread_count: 0 }
          : { owner_unread_count: 0 },
      }),
    ]);

    return NextResponse.json(
      {
        success: true,
        updatedCount: updateResult.count,
        readAt: now.toISOString(),
      },
      { status: 200 }
    );
  } catch (error) {
    console.error("Gagal menandai pesan telah dibaca:", error);
    return NextResponse.json(
      { success: false, error: "Terjadi kesalahan internal saat memperbarui status baca." },
      { status: 500 }
    );
  }
}

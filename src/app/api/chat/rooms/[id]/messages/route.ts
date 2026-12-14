import path from "path";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getChatActorFromRequest, maskContactName } from "@/lib/chat-auth";
import { getBookingContextForRoom } from "@/lib/chat-context";
import { saveUploadedFile, MAX_FILE_SIZE } from "@/lib/upload";

const ALLOWED_CHAT_IMAGE_MIMES = new Set(["image/jpeg", "image/jpg", "image/png", "image/webp"]);
const ALLOWED_CHAT_IMAGE_EXTS = new Set([".jpg", ".jpeg", ".png", ".webp"]);

/**
 * GET /api/chat/rooms/[id]/messages
 * Mengambil seluruh riwayat percakapan di room dan menandai pesan lawan bicara sebagai sudah dibaca
 */
export async function GET(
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
        { success: false, error: "Unauthorized: Silakan login terlebih dahulu untuk mengakses pesan." },
        { status: 401 }
      );
    }

    const { id: roomId } = await props.params;

    const room = await prisma.chatRoom.findUnique({
      where: { id: roomId },
      include: {
        property: {
          select: {
            id: true,
            name: true,
            image_url: true,
            address: true,
            price_per_month: true,
          },
        },
        user: {
          select: {
            id: true,
            name: true,
            avatar: true,
            is_identity_verified: true,
          },
        },
        owner: {
          select: {
            id: true,
            name: true,
            avatar_url: true,
          },
        },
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

    const messages = await prisma.chatMessage.findMany({
      where: { room_id: roomId },
      orderBy: { created_at: "asc" },
    });

    const now = new Date();
    const opponentType = isUserParticipant ? "OWNER" : "USER";

    await prisma.chatMessage.updateMany({
      where: {
        room_id: roomId,
        sender_type: opponentType,
        is_read: false,
      },
      data: {
        is_read: true,
        read_at: now,
      },
    });

    if (actor.type === "USER" && room.user_unread_count > 0) {
      await prisma.chatRoom.update({
        where: { id: roomId },
        data: { user_unread_count: 0 },
      });
    } else if (actor.type === "OWNER" && room.owner_unread_count > 0) {
      await prisma.chatRoom.update({
        where: { id: roomId },
        data: { owner_unread_count: 0 },
      });
    }

    const otherPartyName = isUserParticipant
      ? maskContactName(room.owner.name, "OWNER", room.property.name)
      : maskContactName(room.user.name, "USER");

    const otherPartyAvatar = isUserParticipant ? room.owner.avatar_url : room.user.avatar;
    const bookingContext = await getBookingContextForRoom(
      room.user_id,
      room.property_id,
      room.booking_id
    );

    return NextResponse.json({
      success: true,
      room: {
        id: room.id,
        property_id: room.property_id,
        property_name: room.property.name,
        property_image: room.property.image_url,
        property_price: room.property.price_per_month,
        other_party_name: otherPartyName,
        other_party_avatar: otherPartyAvatar,
        other_party_is_verified: !isUserParticipant ? Boolean(room.user.is_identity_verified) : true,
        chat_tier: bookingContext ? "VERIFIED_TENANT" : "PRE_BOOKING_INQUIRY",
        booking_context: bookingContext,
        current_actor_type: actor.type,
        current_actor_id: actor.id,
      },
      messages: messages.map((m) => ({
        id: m.id,
        room_id: m.room_id,
        sender_type: m.sender_type,
        sender_id: m.sender_id,
        content: m.content,
        attachment_url: m.attachment_url ?? null,
        attachment_type: m.attachment_type ?? null,
        is_read: m.is_read,
        read_at: m.read_at ?? null,
        created_at: m.created_at,
        is_self: m.sender_id === actor.id,
      })),
    });
  } catch (error) {
    console.error("Gagal mengambil pesan chat room:", error);
    return NextResponse.json(
      { success: false, error: "Terjadi kesalahan internal pada server saat mengambil pesan." },
      { status: 500 }
    );
  }
}

/**
 * POST /api/chat/rooms/[id]/messages
 * Mengirim pesan teks dan/atau lampiran foto ke ruang obrolan
 */
export async function POST(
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
        { success: false, error: "Unauthorized: Silakan login terlebih dahulu untuk mengirim pesan." },
        { status: 401 }
      );
    }

    const { id: roomId } = await props.params;

    const room = await prisma.chatRoom.findUnique({
      where: { id: roomId },
      include: {
        property: true,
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
        { success: false, error: "Forbidden: Anda tidak berhak mengirim pesan di ruang obrolan ini." },
        { status: 403 }
      );
    }

    let rawContent = "";
    let attachmentFile: File | null = null;
    const contentType = request.headers.get("content-type") || "";

    if (contentType.includes("multipart/form-data")) {
      const formData = await request.formData();
      const contentField = formData.get("content");
      rawContent = typeof contentField === "string" ? contentField.trim() : "";
      const fileField = formData.get("attachment");
      if (fileField instanceof File && fileField.size > 0) {
        attachmentFile = fileField;
      }
    } else {
      const body = await request.json().catch(() => ({}));
      rawContent = typeof body?.content === "string" ? body.content.trim() : "";
    }

    if (!rawContent && !attachmentFile) {
      return NextResponse.json(
        { success: false, error: "Pesan atau lampiran foto tidak boleh kosong." },
        { status: 400 }
      );
    }

    if (rawContent.length > 1000) {
      return NextResponse.json(
        { success: false, error: "Pesan terlalu panjang (maksimum 1000 karakter)." },
        { status: 400 }
      );
    }

    let attachmentUrl: string | null = null;
    let attachmentType: string | null = null;

    if (attachmentFile) {
      if (attachmentFile.size > MAX_FILE_SIZE) {
        return NextResponse.json(
          { success: false, error: "Ukuran lampiran foto maksimal 10 MB." },
          { status: 400 }
        );
      }

      const mime = (attachmentFile.type || "").toLowerCase();
      const ext = path.extname(attachmentFile.name || "").toLowerCase();
      const isValidMime = mime ? ALLOWED_CHAT_IMAGE_MIMES.has(mime) : false;
      const isValidExt = ext ? ALLOWED_CHAT_IMAGE_EXTS.has(ext) : true;

      if (!isValidMime || !isValidExt) {
        return NextResponse.json(
          { success: false, error: "Lampiran chat hanya mendukung format gambar (JPG, PNG, atau WEBP)." },
          { status: 400 }
        );
      }

      const uploaded = await saveUploadedFile(attachmentFile, "chat");
      attachmentUrl = uploaded.url;
      attachmentType = "IMAGE";
    }

    const now = new Date();
    const previewText = rawContent
      ? rawContent.substring(0, 100)
      : "📷 Mengirim lampiran foto";

    const [newMessage] = await prisma.$transaction([
      prisma.chatMessage.create({
        data: {
          room_id: roomId,
          sender_type: actor.type,
          sender_id: actor.id,
          content: rawContent,
          attachment_url: attachmentUrl,
          attachment_type: attachmentType,
          is_read: false,
          created_at: now,
        },
      }),
      prisma.chatRoom.update({
        where: { id: roomId },
        data: {
          last_message_at: now,
          last_message_preview: previewText,
          ...(actor.type === "USER"
            ? { owner_unread_count: { increment: 1 } }
            : { user_unread_count: { increment: 1 } }),
        },
      }),
    ]);

    const formattedMessage = {
      id: newMessage.id,
      room_id: newMessage.room_id,
      sender_type: newMessage.sender_type,
      sender_id: newMessage.sender_id,
      content: newMessage.content,
      attachment_url: newMessage.attachment_url ?? null,
      attachment_type: newMessage.attachment_type ?? null,
      is_read: newMessage.is_read,
      read_at: newMessage.read_at ?? null,
      created_at: newMessage.created_at,
      is_self: true,
    };

    return NextResponse.json(
      {
        success: true,
        message: formattedMessage,
      },
      { status: 201 }
    );
  } catch (error) {
    console.error("Gagal mengirim pesan chat:", error);
    return NextResponse.json(
      { success: false, error: "Terjadi kesalahan internal pada server saat mengirim pesan." },
      { status: 500 }
    );
  }
}

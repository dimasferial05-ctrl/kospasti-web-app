import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "fs";
import path from "path";
import { jwtVerify } from "jose";
import { NextRequest } from "next/server";
import { GET as getRealtimeToken } from "@/app/api/chat/realtime-token/route";
import { GET as getRooms, POST as createRoom } from "@/app/api/chat/rooms/route";
import { POST as sendMessage } from "@/app/api/chat/rooms/[id]/messages/route";
import { PATCH as markAsRead } from "@/app/api/chat/rooms/[id]/read/route";
import { prisma } from "@/lib/prisma";
import * as chatAuth from "@/lib/chat-auth";
import * as uploadLib from "@/lib/upload";

vi.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction: vi.fn().mockImplementation(async (arg) => {
      if (Array.isArray(arg)) {
        return Promise.all(arg);
      }
      return arg();
    }),
    property: {
      findUnique: vi.fn(),
    },
    booking: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
    },
    chatRoom: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    chatMessage: {
      findMany: vi.fn(),
      create: vi.fn(),
      updateMany: vi.fn(),
    },
  },
}));

vi.mock("@/lib/upload", () => ({
  MAX_FILE_SIZE: 10 * 1024 * 1024,
  detectMediaType: vi.fn((mimeType?: string) =>
    mimeType && mimeType.startsWith("image/") ? "IMAGE" : "VIDEO"
  ),
  saveUploadedFile: vi.fn().mockResolvedValue({
    url: "https://mock-supabase.co/storage/v1/object/public/kospasti-media/chat/foto-kamar.jpg",
    type: "IMAGE",
  }),
}));

describe("Supabase Realtime Postgres Changes, RLS & Chat Enhancements (#462)", () => {
  const TEST_SUPABASE_JWT_SECRET = "super-secret-supabase-jwt-key-for-testing-2026-min-32-chars";

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.SUPABASE_JWT_SECRET = TEST_SUPABASE_JWT_SECRET;
    delete process.env.CHAT_REQUIRE_APPROVED_BOOKING;
  });

  describe("1. Endpoint /api/chat/realtime-token (Supabase JWT setAuth)", () => {
    it("Mengembalikan 401 jika pengguna belum login", async () => {
      vi.spyOn(chatAuth, "getChatActorFromRequest").mockResolvedValue(null);

      const req = new NextRequest("http://localhost:3000/api/chat/realtime-token");
      const res = await getRealtimeToken(req);

      expect(res.status).toBe(401);
    });

    it("Menerbitkan JWT valid dengan klaim aud, role, sub, app_actor_type, dan app_actor_id", async () => {
      vi.spyOn(chatAuth, "getChatActorFromRequest").mockResolvedValue({
        type: "USER",
        id: "user-999",
        name: "Dimas Ferial",
      });

      const req = new NextRequest("http://localhost:3000/api/chat/realtime-token?role=USER");
      const res = await getRealtimeToken(req);
      const data = await res.json();

      expect(res.status).toBe(200);
      expect(data.success).toBe(true);
      expect(data.rlsEnabled).toBe(true);
      expect(typeof data.token).toBe("string");

      const secretKey = new TextEncoder().encode(TEST_SUPABASE_JWT_SECRET);
      const { payload } = await jwtVerify(data.token, secretKey, {
        audience: "authenticated",
      });

      expect(payload.role).toBe("authenticated");
      expect(payload.sub).toBe("user-999");
      expect(payload.app_actor_type).toBe("USER");
      expect(payload.app_actor_id).toBe("user-999");
    });
  });

  describe("2. Konteks Booking & Pembatasan Pra-Booking (/api/chat/rooms)", () => {
    it("Menyertakan chat_tier VERIFIED_TENANT dan room_unit_number saat booking disetujui", async () => {
      vi.spyOn(chatAuth, "getChatActorFromRequest").mockResolvedValue({
        type: "OWNER",
        id: "owner-1",
        name: "Ibu Rafka",
      });

      (prisma.chatRoom.findMany as any).mockResolvedValue([
        {
          id: "room-1",
          property_id: "prop-1",
          user_id: "user-1",
          owner_id: "owner-1",
          booking_id: "bkg-1",
          last_message_at: new Date(),
          last_message_preview: "Siap masuk tanggal 1",
          user_unread_count: 0,
          owner_unread_count: 1,
          created_at: new Date(),
          property: {
            id: "prop-1",
            name: "Bumi Rafka Kost",
            image_url: null,
            address: "Subang",
            price_per_month: 850000,
          },
          user: { id: "user-1", name: "Budi Santoso", avatar: null, is_identity_verified: true },
          owner: { id: "owner-1", name: "Ibu Rafka", avatar_url: null },
        },
      ]);

      (prisma.booking.findMany as any).mockResolvedValue([
        {
          id: "bkg-1",
          user_id: "user-1",
          property_id: "prop-1",
          status: "APPROVED",
          move_in_date: new Date("2026-12-01"),
          room_type: { name: "AC Kamar Mandi Dalam" },
          room_unit: { unit_number: "101", floor: 1 },
        },
      ]);

      const req = new NextRequest("http://localhost:3000/api/chat/rooms?role=OWNER");
      const res = await getRooms(req);
      const data = await res.json();

      expect(res.status).toBe(200);
      expect(data.rooms[0].chat_tier).toBe("VERIFIED_TENANT");
      expect(data.rooms[0].booking_context.room_unit_number).toBe("101");
      expect(data.rooms[0].other_party_is_verified).toBe(true);
    });

    it("Menolak pembuatan room baru (403) jika CHAT_REQUIRE_APPROVED_BOOKING=true dan belum ada booking disetujui", async () => {
      process.env.CHAT_REQUIRE_APPROVED_BOOKING = "true";

      vi.spyOn(chatAuth, "getChatActorFromRequest").mockResolvedValue({
        type: "USER",
        id: "user-1",
        name: "Budi Santoso",
      });

      (prisma.property.findUnique as any).mockResolvedValue({
        id: "prop-1",
        name: "Bumi Rafka Kost",
        owner_id: "owner-1",
      });

      (prisma.booking.findFirst as any).mockResolvedValue(null);

      const req = new NextRequest("http://localhost:3000/api/chat/rooms", {
        method: "POST",
        body: JSON.stringify({ property_id: "prop-1" }),
      });

      const res = await createRoom(req);
      const data = await res.json();

      expect(res.status).toBe(403);
      expect(data.requiresApprovedBooking).toBe(true);
    });
  });

  describe("3. Lampiran Foto Obrolan (/api/chat/rooms/[id]/messages)", () => {
    it("Berhasil mengirim pesan multipart/form-data dengan lampiran foto", async () => {
      vi.spyOn(chatAuth, "getChatActorFromRequest").mockResolvedValue({
        type: "USER",
        id: "user-1",
        name: "Budi",
      });

      (prisma.chatRoom.findUnique as any).mockResolvedValue({
        id: "room-1",
        user_id: "user-1",
        owner_id: "owner-1",
        property: { id: "prop-1", name: "Bumi Rafka Kost" },
      });

      (prisma.chatMessage.create as any).mockResolvedValue({
        id: "msg-img-1",
        room_id: "room-1",
        sender_type: "USER",
        sender_id: "user-1",
        content: "Ini foto kondisi kran air",
        attachment_url:
          "https://mock-supabase.co/storage/v1/object/public/kospasti-media/chat/foto-kamar.jpg",
        attachment_type: "IMAGE",
        is_read: false,
        read_at: null,
        created_at: new Date(),
      });

      const formData = new FormData();
      formData.append("content", "Ini foto kondisi kran air");
      formData.append(
        "attachment",
        new File(["img"], "kran.jpg", { type: "image/jpeg" })
      );

      const req = new NextRequest("http://localhost:3000/api/chat/rooms/room-1/messages", {
        method: "POST",
        body: formData,
      });

      const res = await sendMessage(req, { params: Promise.resolve({ id: "room-1" }) });
      const data = await res.json();

      expect(res.status).toBe(201);
      expect(data.success).toBe(true);
      expect(uploadLib.saveUploadedFile).toHaveBeenCalled();
      expect(data.message.attachment_type).toBe("IMAGE");
      expect(data.message.attachment_url).toContain("kospasti-media/chat");
    });

    it("Menolak berkas non-gambar (misal PDF/video) pada lampiran chat", async () => {
      vi.spyOn(chatAuth, "getChatActorFromRequest").mockResolvedValue({
        type: "USER",
        id: "user-1",
        name: "Budi",
      });

      (prisma.chatRoom.findUnique as any).mockResolvedValue({
        id: "room-1",
        user_id: "user-1",
        owner_id: "owner-1",
        property: { id: "prop-1", name: "Bumi Rafka Kost" },
      });

      const formData = new FormData();
      formData.append("content", "Cek video");
      formData.append(
        "attachment",
        new File(["vid"], "video.mp4", { type: "video/mp4" })
      );

      const req = new NextRequest("http://localhost:3000/api/chat/rooms/room-1/messages", {
        method: "POST",
        body: formData,
      });

      const res = await sendMessage(req, { params: Promise.resolve({ id: "room-1" }) });
      expect(res.status).toBe(400);
    });

    it("Menolak berkas gambar SVG (non-JPG/PNG/WEBP) dengan status 400", async () => {
      vi.spyOn(chatAuth, "getChatActorFromRequest").mockResolvedValue({
        type: "USER",
        id: "user-1",
        name: "Budi",
      });

      (prisma.chatRoom.findUnique as any).mockResolvedValue({
        id: "room-1",
        user_id: "user-1",
        owner_id: "owner-1",
        property: { id: "prop-1", name: "Bumi Rafka Kost" },
      });

      const formData = new FormData();
      formData.append("content", "Lampiran SVG");
      formData.append(
        "attachment",
        new File(["<svg></svg>"], "malicious.svg", { type: "image/svg+xml" })
      );

      const req = new NextRequest("http://localhost:3000/api/chat/rooms/room-1/messages", {
        method: "POST",
        body: formData,
      });

      const res = await sendMessage(req, { params: Promise.resolve({ id: "room-1" }) });
      expect(res.status).toBe(400);
    });
  });

  describe("4. Endpoint Mark-As-Read Real-Time (PATCH /api/chat/rooms/[id]/read)", () => {
    it("Anti-IDOR: Mengembalikan 403 jika bukan partisipan room", async () => {
      vi.spyOn(chatAuth, "getChatActorFromRequest").mockResolvedValue({
        type: "USER",
        id: "intruder-999",
        name: "Penyusup",
      });

      (prisma.chatRoom.findUnique as any).mockResolvedValue({
        id: "room-1",
        user_id: "user-1",
        owner_id: "owner-1",
      });

      const req = new NextRequest("http://localhost:3000/api/chat/rooms/room-1/read", {
        method: "PATCH",
      });

      const res = await markAsRead(req, { params: Promise.resolve({ id: "room-1" }) });
      expect(res.status).toBe(403);
    });

    it("Berhasil menandai pesan lawan sebagai dibaca dan mereset unread counter", async () => {
      vi.spyOn(chatAuth, "getChatActorFromRequest").mockResolvedValue({
        type: "USER",
        id: "user-1",
        name: "Budi",
      });

      (prisma.chatRoom.findUnique as any).mockResolvedValue({
        id: "room-1",
        user_id: "user-1",
        owner_id: "owner-1",
        user_unread_count: 3,
        owner_unread_count: 0,
      });

      (prisma.chatMessage.updateMany as any).mockResolvedValue({ count: 3 });
      (prisma.chatRoom.update as any).mockResolvedValue({ id: "room-1", user_unread_count: 0 });

      const req = new NextRequest("http://localhost:3000/api/chat/rooms/room-1/read", {
        method: "PATCH",
      });

      const res = await markAsRead(req, { params: Promise.resolve({ id: "room-1" }) });
      const data = await res.json();

      expect(res.status).toBe(200);
      expect(data.success).toBe(true);
      expect(data.updatedCount).toBe(3);
      expect(prisma.chatMessage.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { room_id: "room-1", sender_type: "OWNER", is_read: false },
          data: expect.objectContaining({ is_read: true }),
        })
      );
    });
  });

  describe("5. Verifikasi Berkas SQL Setup Supabase (PostGIS, Publication, RLS)", () => {
    it("prisma/supabase-setup.sql memuat PostGIS, REPLICA IDENTITY FULL, supabase_realtime, dan RLS Policy", () => {
      const sqlPath = path.join(process.cwd(), "prisma", "supabase-setup.sql");
      expect(fs.existsSync(sqlPath)).toBe(true);

      const sql = fs.readFileSync(sqlPath, "utf-8");
      expect(sql).toContain("CREATE EXTENSION IF NOT EXISTS postgis");
      expect(sql).toContain('ALTER TABLE "ChatMessage" REPLICA IDENTITY FULL');
      expect(sql).toContain('ALTER TABLE "ChatRoom" REPLICA IDENTITY FULL');
      expect(sql).toContain("ALTER PUBLICATION supabase_realtime ADD TABLE");
      expect(sql).toContain("ENABLE ROW LEVEL SECURITY");
      expect(sql).toContain("REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon, authenticated");
      expect(sql).toContain('GRANT SELECT ON TABLE public."ChatRoom", public."ChatMessage" TO authenticated');
      expect(sql).toContain("app_actor_type");
      expect(sql).toContain("app_actor_id");
    });
  });
});

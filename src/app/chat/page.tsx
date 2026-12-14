"use client";

import { useState, useEffect, useCallback } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { MessageSquare, Loader2, Building, ArrowRight } from "lucide-react";
import { subscribeToUserChatRooms } from "@/lib/supabase-client";
import { ChatBookingBadge, ChatBookingContextView } from "@/components/chat/ChatPrimitives";

interface ChatRoomItem {
  id: string;
  property_id: string;
  property_name: string;
  property_image: string | null;
  property_price: number;
  other_party_name: string;
  other_party_avatar: string | null;
  chat_tier?: "VERIFIED_TENANT" | "PRE_BOOKING_INQUIRY";
  booking_context?: ChatBookingContextView | null;
  last_message_at: string;
  last_message_preview: string | null;
  unread_count: number;
  created_at: string;
}

export default function StudentChatListPage() {
  const router = useRouter();
  const [rooms, setRooms] = useState<ChatRoomItem[]>([]);
  const [userId, setUserId] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState("");

  const fetchRooms = useCallback(
    async (silent = false) => {
      if (!silent) setIsLoading(true);
      try {
        const res = await fetch("/api/chat/rooms?role=USER");
        if (res.status === 401) {
          router.push("/login?callbackUrl=/chat");
          return;
        }
        const data = await res.json();
        if (data && data.success) {
          setRooms(data.rooms || []);
          if (data.actor?.id) {
            setUserId(data.actor.id);
          }
        } else if (data && !silent) {
          setErrorMsg(data.error || "Gagal memuat daftar obrolan.");
        }
      } catch {
        if (!silent) setErrorMsg("Gagal terhubung ke server chat.");
      } finally {
        if (!silent) setIsLoading(false);
      }
    },
    [router]
  );

  useEffect(() => {
    void fetchRooms();
  }, [fetchRooms]);

  useEffect(() => {
    if (!userId) return;
    const unsubscribe = subscribeToUserChatRooms({
      actorType: "USER",
      actorId: userId,
      onRoomUpdate: (updated) => {
        const updatedId = typeof updated.id === "string" ? updated.id : null;
        if (!updatedId) return;

        let found = false;
        setRooms((prev) => {
          const next = prev.map((r) => {
            if (r.id !== updatedId) return r;
            found = true;
            return {
              ...r,
              last_message_preview:
                typeof updated.last_message_preview === "string"
                  ? updated.last_message_preview
                  : r.last_message_preview,
              last_message_at:
                typeof updated.last_message_at === "string"
                  ? updated.last_message_at
                  : r.last_message_at,
              unread_count:
                typeof updated.user_unread_count === "number"
                  ? updated.user_unread_count
                  : r.unread_count,
            };
          });
          return [...next].sort(
            (a, b) =>
              new Date(b.last_message_at).getTime() - new Date(a.last_message_at).getTime()
          );
        });

        if (!found) {
          void fetchRooms(true);
        }
      },
    });
    return () => unsubscribe();
  }, [userId, fetchRooms]);

  const formatTime = (dateStr: string) => {
    try {
      const d = new Date(dateStr);
      return d.toLocaleDateString("id-ID", {
        day: "numeric",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
      });
    } catch {
      return "";
    }
  };

  return (
    <div className="max-w-3xl mx-auto py-6 sm:py-8 px-4 space-y-6">
      <div>
        <h1 className="text-2xl sm:text-3xl font-black text-slate-900 dark:text-white tracking-tight flex items-center gap-2.5">
          <MessageSquare className="w-7 h-7 text-emerald-600" />
          Pesan &amp; Obrolan Saya
        </h1>
        <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">
          Daftar obrolan langsung Anda dengan pengelola kos dengan perlindungan privasi kontak.
        </p>
      </div>

      <div className="bg-white dark:bg-slate-900 rounded-2xl sm:rounded-3xl border border-slate-200/80 dark:border-slate-800 shadow-soft overflow-hidden divide-y divide-slate-100 dark:divide-slate-800">
        {isLoading ? (
          <div className="p-12 text-center text-slate-400 space-y-2">
            <Loader2 className="w-7 h-7 animate-spin mx-auto text-emerald-600" />
            <p className="text-xs font-semibold">Memuat riwayat obrolan...</p>
          </div>
        ) : errorMsg ? (
          <div className="p-8 text-center text-rose-500 text-xs">{errorMsg}</div>
        ) : rooms.length === 0 ? (
          <div className="p-12 text-center text-slate-400 space-y-3">
            <div className="w-12 h-12 rounded-2xl bg-slate-100 dark:bg-slate-800 flex items-center justify-center mx-auto text-slate-400">
              <MessageSquare className="w-6 h-6" />
            </div>
            <p className="text-sm font-bold text-slate-700 dark:text-slate-300">Belum ada obrolan aktif</p>
            <p className="text-xs text-slate-400 max-w-sm mx-auto">
              Anda dapat memulai percakapan dengan pengelola kos melalui tombol &quot;Chat Pengelola&quot; di halaman detail kos.
            </p>
            <Link
              href="/search"
              className="inline-flex items-center gap-1.5 px-4 py-2 bg-emerald-600 text-white rounded-xl text-xs font-bold hover:bg-emerald-700 transition"
            >
              <span>Cari Kos Nyaman</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </Link>
          </div>
        ) : (
          rooms.map((room) => (
            <Link
              key={room.id}
              href={`/chat/${room.id}`}
              className="p-4 sm:p-5 flex items-center justify-between gap-4 hover:bg-slate-50 dark:hover:bg-slate-800/50 transition cursor-pointer"
            >
              <div className="flex items-center gap-3.5 min-w-0">
                <div className="w-12 h-12 rounded-2xl bg-emerald-100 dark:bg-emerald-950/60 text-emerald-600 dark:text-emerald-400 font-extrabold text-sm flex items-center justify-center shrink-0 border border-emerald-200 dark:border-emerald-800">
                  <Building className="w-6 h-6" />
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-2 mb-0.5">
                    <h3 className="font-extrabold text-sm text-slate-900 dark:text-white truncate">
                      {room.other_party_name}
                    </h3>
                  </div>
                  <div className="flex items-center gap-2 flex-wrap mb-1">
                    <p className="text-xs font-semibold text-emerald-600 dark:text-emerald-400 truncate">
                      {room.property_name}
                    </p>
                    <ChatBookingBadge
                      chatTier={room.chat_tier}
                      bookingContext={room.booking_context}
                    />
                  </div>
                  <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                    {room.last_message_preview || "Belum ada pesan"}
                  </p>
                </div>
              </div>

              <div className="text-right shrink-0 space-y-1">
                <span className="text-[11px] text-slate-400 block">{formatTime(room.last_message_at)}</span>
                {room.unread_count > 0 && (
                  <span className="inline-flex items-center justify-center px-2 py-0.5 rounded-full bg-emerald-600 text-white text-[10px] font-extrabold">
                    {room.unread_count} baru
                  </span>
                )}
              </div>
            </Link>
          ))
        )}
      </div>
    </div>
  );
}

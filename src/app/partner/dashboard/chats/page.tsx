"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import {
  MessageSquare,
  Send,
  Loader2,
  Building,
  User,
  ShieldCheck,
  Search,
  ArrowLeft,
  ImagePlus,
  X,
} from "lucide-react";
import {
  subscribeToChatRoom,
  subscribeToUserChatRooms,
  broadcastChatMessage,
  sendTypingIndicator,
  type RealtimeConnectionStatus,
} from "@/lib/supabase-client";
import {
  ChatBookingBadge,
  ChatBookingContextView,
  ChatImageLightbox,
  ChatMessageBubble,
  ChatMessageView,
  RealtimeStatusPill,
} from "@/components/chat/ChatPrimitives";

interface ChatRoomItem {
  id: string;
  property_id: string;
  property_name: string;
  property_image: string | null;
  property_price: number;
  other_party_name: string;
  other_party_avatar: string | null;
  other_party_is_verified?: boolean;
  chat_tier?: "VERIFIED_TENANT" | "PRE_BOOKING_INQUIRY";
  booking_context?: ChatBookingContextView | null;
  last_message_at: string;
  last_message_preview: string | null;
  unread_count: number;
  created_at: string;
}

export default function PartnerChatsPage() {
  const [rooms, setRooms] = useState<ChatRoomItem[]>([]);
  const [ownerId, setOwnerId] = useState<string | null>(null);
  const [selectedRoomId, setSelectedRoomId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessageView[]>([]);
  const [selectedRoomDetails, setSelectedRoomDetails] = useState<any>(null);
  const [inputText, setInputText] = useState("");
  const [attachmentFile, setAttachmentFile] = useState<File | null>(null);
  const [attachmentPreview, setAttachmentPreview] = useState<string | null>(null);
  const [lightboxImage, setLightboxImage] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [isLoadingRooms, setIsLoadingRooms] = useState(true);
  const [isLoadingMessages, setIsLoadingMessages] = useState(false);
  const [isSending, setIsSending] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const [connectionStatus, setConnectionStatus] =
    useState<RealtimeConnectionStatus>("CONNECTING");
  const [isOtherTyping, setIsOtherTyping] = useState(false);

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const typingTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const otherTypingTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 1. Fetch Rooms
  const fetchRooms = useCallback(async (silent = false) => {
    if (!silent) setIsLoadingRooms(true);
    try {
      const res = await fetch("/api/chat/rooms?role=OWNER");
      const data = await res.json();
      if (res.ok && data.success) {
        setRooms(data.rooms || []);
        if (data.actor?.id) {
          setOwnerId(data.actor.id);
        }
        if (data.rooms && data.rooms.length > 0) {
          setSelectedRoomId((prev) => {
            if (prev) return prev;
            if (typeof window !== "undefined" && window.innerWidth >= 768) {
              return data.rooms[0].id;
            }
            return null;
          });
        }
      } else if (!silent) {
        setErrorMsg(data.error || "Gagal memuat percakapan.");
      }
    } catch {
      if (!silent) setErrorMsg("Gagal terhubung ke server chat.");
    } finally {
      if (!silent) setIsLoadingRooms(false);
    }
  }, []);

  useEffect(() => {
    fetchRooms();
  }, [fetchRooms]);

  // Real-time daftar room milik owner via Postgres Changes
  useEffect(() => {
    if (!ownerId) return;
    const unsubscribeRooms = subscribeToUserChatRooms({
      actorType: "OWNER",
      actorId: ownerId,
      onRoomUpdate: () => {
        void fetchRooms(true);
      },
    });
    return () => unsubscribeRooms();
  }, [ownerId, fetchRooms]);

  const markRoomAsRead = useCallback(async (roomId: string) => {
    try {
      await fetch(`/api/chat/rooms/${roomId}/read?role=OWNER`, {
        method: "PATCH",
      });
    } catch {
      // Abaikan error sementara
    }
  }, []);

  // 2. Fetch Messages saat selectedRoomId berubah
  const fetchMessages = useCallback(async (roomId: string, silent = false) => {
    if (!silent) setIsLoadingMessages(true);
    try {
      const res = await fetch(`/api/chat/rooms/${roomId}/messages?role=OWNER`);
      const data = await res.json();
      if (res.ok && data.success) {
        setMessages(data.messages || []);
        setSelectedRoomDetails(data.room || null);
        setRooms((prev) =>
          prev.map((r) => (r.id === roomId ? { ...r, unread_count: 0 } : r))
        );
      }
    } catch (err) {
      console.error("Gagal memuat pesan:", err);
    } finally {
      if (!silent) setIsLoadingMessages(false);
    }
  }, []);

  useEffect(() => {
    if (!selectedRoomId) return;
    setIsOtherTyping(false);
    fetchMessages(selectedRoomId);

    // Supabase Realtime Postgres Changes (INSERT + UPDATE) + Typing Indicator
    const unsubscribe = subscribeToChatRoom({
      roomId: selectedRoomId,
      preferredRole: "OWNER",
      onStatusChange: (status) => {
        setConnectionStatus(status);
      },
      onMessageInsert: (newMsg) => {
        const isSelf = newMsg.sender_type === "OWNER";
        setMessages((prev) => {
          if (prev.some((m) => m.id === newMsg.id)) return prev;
          return [...prev, { ...newMsg, is_self: isSelf }];
        });

        setRooms((prev) =>
          prev.map((r) =>
            r.id === selectedRoomId
              ? {
                  ...r,
                  last_message_preview:
                    newMsg.content || (newMsg.attachment_url ? "📷 Mengirim lampiran foto" : ""),
                  last_message_at: newMsg.created_at,
                  unread_count: 0,
                }
              : r
          )
        );

        if (!isSelf) {
          setIsOtherTyping(false);
          void markRoomAsRead(selectedRoomId);
        }
      },
      onMessageUpdate: (updatedMsg) => {
        setMessages((prev) =>
          prev.map((m) =>
            m.id === updatedMsg.id
              ? { ...m, is_read: updatedMsg.is_read, read_at: updatedMsg.read_at }
              : m
          )
        );
      },
      onTypingChange: (payload) => {
        if (payload.actorType === "USER") {
          setIsOtherTyping(Boolean(payload.isTyping));
          if (otherTypingTimeoutRef.current) {
            clearTimeout(otherTypingTimeoutRef.current);
          }
          if (payload.isTyping) {
            otherTypingTimeoutRef.current = setTimeout(() => {
              setIsOtherTyping(false);
            }, 3000);
          }
        }
      },
    });

    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        void fetchMessages(selectedRoomId, true);
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      unsubscribe();
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      if (typingTimeoutRef.current) clearTimeout(typingTimeoutRef.current);
      if (otherTypingTimeoutRef.current) clearTimeout(otherTypingTimeoutRef.current);
    };
  }, [selectedRoomId, fetchMessages, markRoomAsRead]);

  // Scroll otomatis ke pesan terbawah
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, isOtherTyping]);

  const handleInputChange = (val: string) => {
    setInputText(val);
    if (!selectedRoomId) return;

    void sendTypingIndicator(selectedRoomId, "OWNER", val.trim().length > 0);
    if (typingTimeoutRef.current) {
      clearTimeout(typingTimeoutRef.current);
    }
    typingTimeoutRef.current = setTimeout(() => {
      void sendTypingIndicator(selectedRoomId, "OWNER", false);
    }, 2000);
  };

  const handleSelectAttachment = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      alert("Harap pilih file gambar (JPG, PNG, atau WEBP).");
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      alert("Ukuran gambar maksimal 10 MB.");
      return;
    }
    setAttachmentFile(file);
    setAttachmentPreview(URL.createObjectURL(file));
  };

  const clearAttachment = () => {
    setAttachmentFile(null);
    if (attachmentPreview) {
      URL.revokeObjectURL(attachmentPreview);
      setAttachmentPreview(null);
    }
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
  };

  // 3. Kirim Pesan
  const handleSendMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = inputText.trim();
    if ((!trimmed && !attachmentFile) || !selectedRoomId || isSending) return;

    setIsSending(true);
    try {
      let res: Response;
      if (attachmentFile) {
        const formData = new FormData();
        formData.append("content", trimmed);
        formData.append("attachment", attachmentFile);
        res = await fetch(`/api/chat/rooms/${selectedRoomId}/messages?role=OWNER`, {
          method: "POST",
          body: formData,
        });
      } else {
        res = await fetch(`/api/chat/rooms/${selectedRoomId}/messages?role=OWNER`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ content: trimmed }),
        });
      }

      const data = await res.json();

      if (res.ok && data.success) {
        setInputText("");
        clearAttachment();
        void sendTypingIndicator(selectedRoomId, "OWNER", false);

        setMessages((prev) => {
          if (prev.some((m) => m.id === data.message.id)) return prev;
          return [...prev, data.message];
        });

        if (connectionStatus === "FALLBACK") {
          await broadcastChatMessage(selectedRoomId, data.message);
        }

        const preview = trimmed || "📷 Mengirim lampiran foto";
        setRooms((prev) =>
          prev.map((r) =>
            r.id === selectedRoomId
              ? { ...r, last_message_preview: preview, last_message_at: new Date().toISOString() }
              : r
          )
        );
      } else {
        alert(data.error || "Gagal mengirim pesan.");
      }
    } catch {
      alert("Terjadi kesalahan koneksi saat mengirim pesan.");
    } finally {
      setIsSending(false);
    }
  };

  const filteredRooms = rooms.filter((r) => {
    const q = searchQuery.toLowerCase();
    return (
      r.other_party_name.toLowerCase().includes(q) ||
      r.property_name.toLowerCase().includes(q) ||
      (r.last_message_preview && r.last_message_preview.toLowerCase().includes(q))
    );
  });

  const formatTime = (dateStr: string) => {
    try {
      const d = new Date(dateStr);
      return d.toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit" });
    } catch {
      return "";
    }
  };

  return (
    <div className="space-y-6">
      {/* Page Title */}
      <div>
        <h1 className="text-2xl sm:text-3xl font-black text-slate-900 dark:text-white tracking-tight flex items-center gap-2.5">
          <MessageSquare className="w-7 h-7 text-emerald-500" />
          Pesan &amp; Obrolan Masuk
        </h1>
        <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">
          Tanya jawab langsung dengan calon penyewa secara real-time dengan perlindungan privasi kontak.
        </p>
      </div>

      {errorMsg && (
        <div className="p-4 rounded-2xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800/60 text-xs font-semibold text-rose-700 dark:text-rose-300">
          {errorMsg}
        </div>
      )}

      {/* Main Chat Interface */}
      <div className="bg-white dark:bg-slate-900 rounded-2xl sm:rounded-3xl border border-slate-200/80 dark:border-slate-800 shadow-soft overflow-hidden h-[75vh] flex">
        {/* Left Column: Rooms List */}
        <div
          className={`w-full md:w-80 lg:w-96 border-r border-slate-200 dark:border-slate-800 flex flex-col shrink-0 ${
            selectedRoomId ? "hidden md:flex" : "flex"
          }`}
        >
          {/* Search Header */}
          <div className="p-4 border-b border-slate-100 dark:border-slate-800 space-y-3">
            <div className="relative">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Cari penyewa atau kos..."
                className="w-full pl-9 pr-4 py-2 text-xs rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-emerald-500"
              />
            </div>
          </div>

          {/* Room Items */}
          <div className="flex-1 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800/60">
            {isLoadingRooms ? (
              <div className="p-8 text-center text-slate-400 space-y-2">
                <Loader2 className="w-6 h-6 animate-spin mx-auto text-emerald-500" />
                <p className="text-xs">Memuat obrolan...</p>
              </div>
            ) : filteredRooms.length === 0 ? (
              <div className="p-8 text-center text-slate-400 space-y-2">
                <MessageSquare className="w-8 h-8 mx-auto text-slate-300 dark:text-slate-600" />
                <p className="text-xs font-semibold text-slate-500">Belum ada pesan masuk.</p>
                <p className="text-[11px] text-slate-400">
                  Pertanyaan dari calon penyewa di halaman kos Anda akan muncul di sini.
                </p>
              </div>
            ) : (
              filteredRooms.map((room) => {
                const isSelected = room.id === selectedRoomId;
                return (
                  <button
                    key={room.id}
                    type="button"
                    onClick={() => setSelectedRoomId(room.id)}
                    className={`w-full text-left p-4 transition-colors flex items-start gap-3 hover:bg-slate-50 dark:hover:bg-slate-800/50 cursor-pointer ${
                      isSelected
                        ? "bg-emerald-50/70 dark:bg-emerald-950/30 border-l-4 border-emerald-500"
                        : ""
                    }`}
                  >
                    <div className="w-11 h-11 rounded-2xl bg-emerald-100 dark:bg-emerald-950/60 text-emerald-600 dark:text-emerald-400 font-black text-sm flex items-center justify-center shrink-0 border border-emerald-200 dark:border-emerald-800">
                      {room.other_party_name.slice(0, 2).toUpperCase()}
                    </div>

                    <div className="flex-1 min-w-0">
                      <div className="flex items-center justify-between gap-1 mb-0.5">
                        <span className="font-bold text-xs text-slate-900 dark:text-white truncate">
                          {room.other_party_name}
                        </span>
                        <span className="text-[10px] text-slate-400 shrink-0">
                          {formatTime(room.last_message_at)}
                        </span>
                      </div>

                      <div className="flex items-center gap-1.5 flex-wrap mb-1">
                        <p className="text-[11px] font-semibold text-emerald-600 dark:text-emerald-400 truncate">
                          {room.property_name}
                        </p>
                        {room.booking_context?.room_unit_number && (
                          <span className="text-[10px] font-bold px-1.5 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300">
                            Kamar {room.booking_context.room_unit_number}
                          </span>
                        )}
                      </div>

                      <div className="flex items-center justify-between gap-2">
                        <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                          {room.last_message_preview || "Belum ada pesan"}
                        </p>
                        {room.unread_count > 0 && (
                          <span className="w-4 h-4 rounded-full bg-emerald-600 text-white text-[9px] font-extrabold flex items-center justify-center shrink-0">
                            {room.unread_count}
                          </span>
                        )}
                      </div>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </div>

        {/* Right Column: Chat Window */}
        <div
          className={`flex-1 flex flex-col bg-slate-50/50 dark:bg-slate-950/50 ${
            selectedRoomId ? "flex" : "hidden md:flex"
          }`}
        >
          {selectedRoomId ? (
            <>
              {/* Chat Header */}
              <div className="p-4 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3 shrink-0">
                <div className="flex items-center gap-3 min-w-0">
                  <button
                    type="button"
                    onClick={() => setSelectedRoomId(null)}
                    className="p-1.5 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500 md:hidden shrink-0"
                  >
                    <ArrowLeft className="w-4 h-4" />
                  </button>

                  <div className="w-10 h-10 rounded-2xl bg-emerald-100 dark:bg-emerald-950/60 text-emerald-600 dark:text-emerald-400 font-extrabold text-xs flex items-center justify-center border border-emerald-200 dark:border-emerald-800 shrink-0">
                    <User className="w-5 h-5" />
                  </div>

                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <h3 className="font-extrabold text-sm text-slate-900 dark:text-white leading-tight truncate">
                        {selectedRoomDetails?.other_party_name || "Calon Penyewa"}
                      </h3>
                      {selectedRoomDetails?.other_party_is_verified && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800">
                          <ShieldCheck className="w-3 h-3 text-emerald-600 dark:text-emerald-400" />
                          <span>Terverifikasi</span>
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-2 flex-wrap mt-0.5">
                      <p className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 flex items-center gap-1 truncate">
                        <Building className="w-3 h-3 text-slate-400" />
                        <span>{selectedRoomDetails?.property_name || "Properti Kos"}</span>
                      </p>
                      <ChatBookingBadge
                        chatTier={selectedRoomDetails?.chat_tier}
                        bookingContext={selectedRoomDetails?.booking_context}
                      />
                    </div>
                  </div>
                </div>

                {/* Realtime Connection Pill */}
                <RealtimeStatusPill status={connectionStatus} />
              </div>

              {/* Chat Messages Body */}
              <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-3">
                {/* Privacy Note Banner */}
                <div className="p-3 rounded-2xl bg-indigo-50/70 dark:bg-indigo-950/40 border border-indigo-150 dark:border-indigo-800/40 text-center text-xs text-indigo-700 dark:text-indigo-300 space-y-1 max-w-md mx-auto">
                  <div className="flex items-center justify-center gap-1.5 font-bold">
                    <ShieldCheck className="w-4 h-4" />
                    <span>Perlindungan Privasi KosPasti</span>
                  </div>
                  <p className="text-[11px]">
                    Nomor WhatsApp kedua pihak disamarkan. Transaksi sewa dan deposit aman hanya melalui sistem Escrow KosPasti.
                  </p>
                </div>

                {isLoadingMessages ? (
                  <div className="py-12 text-center text-slate-400">
                    <Loader2 className="w-6 h-6 animate-spin mx-auto text-emerald-500 mb-2" />
                    <p className="text-xs">Memuat riwayat pesan...</p>
                  </div>
                ) : messages.length === 0 ? (
                  <div className="py-12 text-center text-slate-400">
                    <p className="text-xs">Belum ada pesan. Mulai sapa calon penyewa!</p>
                  </div>
                ) : (
                  messages.map((m) => (
                    <ChatMessageBubble
                      key={m.id}
                      message={m}
                      formatTime={formatTime}
                      onPreviewImage={setLightboxImage}
                    />
                  ))
                )}

                {isOtherTyping && (
                  <div className="flex items-start">
                    <div className="px-3.5 py-2 rounded-2xl rounded-bl-xs bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 text-[11px] font-medium text-slate-500 dark:text-slate-400 flex items-center gap-2 shadow-xs">
                      <span className="flex gap-1">
                        <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-bounce" />
                        <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-bounce [animation-delay:150ms]" />
                        <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-bounce [animation-delay:300ms]" />
                      </span>
                      <span>Penyewa sedang mengetik...</span>
                    </div>
                  </div>
                )}
                <div ref={messagesEndRef} />
              </div>

              {/* Attachment Preview Bar */}
              {attachmentPreview && (
                <div className="px-4 py-2.5 bg-slate-50 dark:bg-slate-800/70 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5 min-w-0">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={attachmentPreview}
                      alt="Preview lampiran"
                      className="w-12 h-12 rounded-xl object-cover border border-slate-200 dark:border-slate-700"
                    />
                    <div className="min-w-0">
                      <p className="text-xs font-bold text-slate-800 dark:text-slate-200 truncate">
                        {attachmentFile?.name}
                      </p>
                      <p className="text-[10px] text-slate-400">Siap dikirim ke penyewa</p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={clearAttachment}
                    className="p-1.5 rounded-lg hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-500 cursor-pointer"
                    aria-label="Hapus lampiran"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              )}

              {/* Chat Input Bar */}
              <form
                onSubmit={handleSendMessage}
                className="p-3 sm:p-4 bg-white dark:bg-slate-900 border-t border-slate-200 dark:border-slate-800 flex items-center gap-2 shrink-0"
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/jpeg,image/png,image/webp"
                  onChange={handleSelectAttachment}
                  className="hidden"
                />
                <button
                  type="button"
                  disabled={isSending}
                  onClick={() => fileInputRef.current?.click()}
                  className="p-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-emerald-50 hover:text-emerald-600 hover:border-emerald-300 transition cursor-pointer active:scale-95 disabled:opacity-50"
                  title="Kirim lampiran foto"
                  aria-label="Kirim lampiran foto"
                >
                  <ImagePlus className="w-4 h-4" />
                </button>

                <input
                  type="text"
                  value={inputText}
                  onChange={(e) => handleInputChange(e.target.value)}
                  placeholder="Ketik balasan untuk penyewa..."
                  className="flex-1 px-4 py-2.5 text-xs sm:text-sm rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                />
                <button
                  type="submit"
                  disabled={(!inputText.trim() && !attachmentFile) || isSending}
                  className="px-4 py-2.5 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white font-bold text-xs sm:text-sm rounded-xl shadow-xs transition-all active:scale-95 flex items-center gap-1.5 cursor-pointer"
                >
                  {isSending ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <>
                      <Send className="w-4 h-4" />
                      <span className="hidden sm:inline">Kirim</span>
                    </>
                  )}
                </button>
              </form>
            </>
          ) : (
            <div className="flex-1 flex flex-col items-center justify-center text-slate-400 p-8 text-center">
              <div className="w-16 h-16 rounded-3xl bg-slate-100 dark:bg-slate-800/60 flex items-center justify-center text-slate-400 mb-4">
                <MessageSquare className="w-8 h-8" />
              </div>
              <h3 className="font-extrabold text-base text-slate-700 dark:text-slate-200">
                Pilih Percakapan
              </h3>
              <p className="text-xs text-slate-400 max-w-sm mt-1">
                Pilih salah satu pesan di sebelah kiri untuk melihat percakapan dan membalas calon penyewa.
              </p>
            </div>
          )}
        </div>
      </div>

      <ChatImageLightbox imageUrl={lightboxImage} onClose={() => setLightboxImage(null)} />
    </div>
  );
}

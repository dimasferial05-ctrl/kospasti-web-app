"use client";

import React, { useState, useRef, useEffect } from "react";
import { CheckCheck, DoorOpen, HelpCircle, ImagePlus, Loader2, Send, ShieldCheck, X } from "lucide-react";
import {
  sendTypingIndicator,
  type RealtimeConnectionStatus,
} from "@/lib/supabase-client";

export interface ChatBookingContextView {
  id: string;
  status: string;
  move_in_date: string;
  room_type_name: string | null;
  room_unit_number: string | null;
  room_unit_floor?: number | null;
}

export interface ChatMessageView {
  id: string;
  room_id: string;
  sender_type: "USER" | "OWNER" | "SYSTEM";
  sender_id: string;
  content: string;
  attachment_url?: string | null;
  attachment_type?: string | null;
  is_read: boolean;
  read_at?: string | null;
  created_at: string;
  is_self: boolean;
}

export function ChatBookingBadge({
  chatTier,
  bookingContext,
}: {
  chatTier?: "VERIFIED_TENANT" | "PRE_BOOKING_INQUIRY";
  bookingContext?: ChatBookingContextView | null;
}) {
  if (chatTier === "VERIFIED_TENANT" && bookingContext) {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800">
        {bookingContext.room_unit_number ? (
          <>
            <DoorOpen className="w-3 h-3 text-emerald-600 dark:text-emerald-400" />
            <span>Penghuni • Kamar {bookingContext.room_unit_number}</span>
          </>
        ) : (
          <>
            <ShieldCheck className="w-3 h-3 text-emerald-600 dark:text-emerald-400" />
            <span>
              Penghuni{bookingContext.room_type_name ? ` • ${bookingContext.room_type_name}` : ""}
            </span>
          </>
        )}
      </span>
    );
  }

  return (
    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700">
      <HelpCircle className="w-3 h-3 text-slate-400" />
      <span>Tanya Sebelum Sewa</span>
    </span>
  );
}

export function RealtimeStatusPill({ status }: { status: RealtimeConnectionStatus }) {
  const config =
    status === "LIVE"
      ? {
          dot: "bg-emerald-500 animate-pulse",
          wrapper:
            "bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800",
          label: "Realtime Live",
        }
      : status === "FALLBACK"
      ? {
          dot: "bg-amber-500",
          wrapper:
            "bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-800",
          label: "Terhubung",
        }
      : status === "CONNECTING"
      ? {
          dot: "bg-slate-400 animate-pulse",
          wrapper:
            "bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700",
          label: "Menghubungkan...",
        }
      : {
          dot: "bg-rose-500",
          wrapper:
            "bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 border-rose-200 dark:border-rose-800",
          label: "Terputus",
        };

  return (
    <div
      className={`hidden sm:inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-[10px] font-bold ${config.wrapper}`}
    >
      <span className={`w-1.5 h-1.5 rounded-full ${config.dot}`} />
      <span>{config.label}</span>
    </div>
  );
}

export function ChatMessageBubble({
  message,
  formatTime,
  onPreviewImage,
}: {
  message: ChatMessageView;
  formatTime: (dateStr: string) => string;
  onPreviewImage: (url: string) => void;
}) {
  const isSelf = message.is_self;

  return (
    <div className={`flex flex-col ${isSelf ? "items-end" : "items-start"}`}>
      <div
        className={`max-w-[82%] sm:max-w-md p-3 rounded-2xl text-xs sm:text-sm leading-relaxed shadow-xs space-y-2 ${
          isSelf
            ? "bg-emerald-600 text-white rounded-br-xs"
            : "bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100 border border-slate-200/80 dark:border-slate-800 rounded-bl-xs"
        }`}
      >
        {message.attachment_url && (
          <button
            type="button"
            onClick={() => onPreviewImage(message.attachment_url!)}
            className="block w-full overflow-hidden rounded-xl border border-black/10 dark:border-white/10 cursor-zoom-in focus:outline-none focus:ring-2 focus:ring-emerald-400"
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={message.attachment_url}
              alt="Lampiran foto obrolan"
              className="max-h-60 w-full object-cover hover:scale-[1.02] transition-transform duration-200"
              loading="lazy"
            />
          </button>
        )}

        {message.content && (
          <p className="whitespace-pre-wrap break-words px-0.5">{message.content}</p>
        )}

        <div
          className={`flex items-center justify-end gap-1 text-[10px] ${
            isSelf ? "text-emerald-100" : "text-slate-400"
          }`}
        >
          <span>{formatTime(message.created_at)}</span>
          {isSelf && (
            <span
              title={
                message.is_read
                  ? `Dibaca${message.read_at ? ` pada ${formatTime(message.read_at)}` : ""}`
                  : "Terkirim"
              }
              className="inline-flex items-center gap-0.5"
            >
              <CheckCheck
                className={`w-3.5 h-3.5 transition-colors ${
                  message.is_read ? "text-sky-200" : "text-emerald-200/60"
                }`}
              />
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

export function ChatImageLightbox({
  imageUrl,
  onClose,
}: {
  imageUrl: string | null;
  onClose: () => void;
}) {
  if (!imageUrl) return null;

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-xs flex items-center justify-center p-4"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Pratinjau foto obrolan"
    >
      <div
        className="relative max-w-3xl max-h-[85vh] w-full flex items-center justify-center"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          onClick={onClose}
          className="absolute -top-3 -right-3 z-10 w-9 h-9 rounded-full bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100 shadow-lg border border-slate-200 dark:border-slate-700 flex items-center justify-center hover:bg-slate-100 transition cursor-pointer active:scale-95"
          aria-label="Tutup pratinjau foto"
        >
          <X className="w-4 h-4" />
        </button>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={imageUrl}
          alt="Pratinjau lampiran obrolan"
          className="max-h-[82vh] max-w-full rounded-2xl object-contain shadow-2xl border border-white/10"
        />
      </div>
    </div>
  );
}

const TYPING_THROTTLE_MS = 1500;
const ALLOWED_IMAGE_MIMES = new Set(["image/jpeg", "image/jpg", "image/png", "image/webp"]);

export function ChatComposer({
  roomId,
  actorType,
  placeholder,
  attachmentReadyText = "Siap dikirim bersama pesan",
  isSending,
  onSend,
  onInputFocus,
}: {
  roomId: string;
  actorType: "USER" | "OWNER";
  placeholder: string;
  attachmentReadyText?: string;
  isSending: boolean;
  onSend: (payload: { content: string; attachmentFile: File | null }) => Promise<boolean>;
  onInputFocus?: () => void;
}) {
  const [inputText, setInputText] = useState("");
  const [attachmentFile, setAttachmentFile] = useState<File | null>(null);
  const [attachmentPreview, setAttachmentPreview] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const previewUrlRef = useRef<string | null>(null);
  const typingTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastTypingSentAtRef = useRef<number>(0);

  const revokePreview = () => {
    if (previewUrlRef.current) {
      URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = null;
    }
  };

  const clearAttachment = () => {
    setAttachmentFile(null);
    revokePreview();
    setAttachmentPreview(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
  };

  // Reset draft & lampiran saat berpindah room, serta cleanup URL/timer saat unmount
  useEffect(() => {
    setInputText("");
    clearAttachment();
    lastTypingSentAtRef.current = 0;
    if (typingTimeoutRef.current) {
      clearTimeout(typingTimeoutRef.current);
      typingTimeoutRef.current = null;
    }
    return () => {
      revokePreview();
      if (typingTimeoutRef.current) {
        clearTimeout(typingTimeoutRef.current);
      }
    };
  }, [roomId]);

  const handleInputChange = (val: string) => {
    setInputText(val);
    if (!roomId) return;

    const hasText = val.trim().length > 0;
    const now = Date.now();
    if (hasText && now - lastTypingSentAtRef.current >= TYPING_THROTTLE_MS) {
      lastTypingSentAtRef.current = now;
      void sendTypingIndicator(roomId, actorType, true);
    } else if (!hasText) {
      lastTypingSentAtRef.current = 0;
      void sendTypingIndicator(roomId, actorType, false);
    }

    if (typingTimeoutRef.current) {
      clearTimeout(typingTimeoutRef.current);
    }
    if (hasText) {
      typingTimeoutRef.current = setTimeout(() => {
        lastTypingSentAtRef.current = 0;
        void sendTypingIndicator(roomId, actorType, false);
      }, 2000);
    }
  };

  const handleSelectAttachment = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!ALLOWED_IMAGE_MIMES.has(file.type.toLowerCase())) {
      alert("Harap pilih file gambar (JPG, PNG, atau WEBP).");
      e.target.value = "";
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      alert("Ukuran gambar maksimal 10 MB.");
      e.target.value = "";
      return;
    }
    revokePreview();
    const nextUrl = URL.createObjectURL(file);
    previewUrlRef.current = nextUrl;
    setAttachmentFile(file);
    setAttachmentPreview(nextUrl);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = inputText.trim();
    if ((!trimmed && !attachmentFile) || isSending) return;

    const sent = await onSend({ content: trimmed, attachmentFile });
    if (sent) {
      setInputText("");
      clearAttachment();
      lastTypingSentAtRef.current = 0;
      if (typingTimeoutRef.current) {
        clearTimeout(typingTimeoutRef.current);
        typingTimeoutRef.current = null;
      }
      void sendTypingIndicator(roomId, actorType, false);
    }
  };

  return (
    <>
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
              <p className="text-[10px] text-slate-400">{attachmentReadyText}</p>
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

      <form
        onSubmit={handleSubmit}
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
          onFocus={onInputFocus}
          placeholder={placeholder}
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
  );
}

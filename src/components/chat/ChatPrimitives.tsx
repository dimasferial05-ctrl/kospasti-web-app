"use client";

import React from "react";
import { CheckCheck, DoorOpen, HelpCircle, ShieldCheck, X } from "lucide-react";
import type { RealtimeConnectionStatus } from "@/lib/supabase-client";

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

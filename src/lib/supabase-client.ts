import { createClient, SupabaseClient, RealtimeChannel } from "@supabase/supabase-js";

let browserClient: SupabaseClient | null = null;
const REALTIME_TOKEN_REFRESH_MS = 90 * 60 * 1000; // Refresh token sebelum kedaluwarsa 2 jam

export interface RealtimeChatMessage {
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
}

export type RealtimeConnectionStatus = "CONNECTING" | "LIVE" | "FALLBACK" | "DISCONNECTED";

export interface SubscribeToChatRoomOptions {
  roomId: string;
  preferredRole?: "USER" | "OWNER";
  onMessageInsert: (message: RealtimeChatMessage) => void;
  onMessageUpdate?: (message: RealtimeChatMessage) => void;
  onTypingChange?: (payload: { actorType: "USER" | "OWNER"; isTyping: boolean }) => void;
  onStatusChange?: (status: RealtimeConnectionStatus) => void;
}

/**
 * Mengambil instance Supabase Client untuk browser (Client-Side).
 * Menggunakan NEXT_PUBLIC_SUPABASE_URL dan NEXT_PUBLIC_SUPABASE_ANON_KEY.
 */
export function getSupabaseBrowserClient(): SupabaseClient | null {
  if (typeof window === "undefined") {
    return null;
  }

  if (browserClient) {
    return browserClient;
  }

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  if (supabaseUrl && supabaseAnonKey) {
    try {
      browserClient = createClient(supabaseUrl, supabaseAnonKey, {
        realtime: {
          params: {
            eventsPerSecond: 10,
          },
        },
      });
      return browserClient;
    } catch (err) {
      console.warn("[Supabase Realtime] Gagal menginisialisasi browser client:", err);
      return null;
    }
  }

  return null;
}

/**
 * Mengambil JWT Realtime dari backend dan mengautentikasi koneksi WebSocket Supabase (`setAuth`)
 * agar kebijakan Row Level Security (RLS) pada tabel ChatRoom & ChatMessage terpenuhi.
 * Selalu mengambil token baru dari server agar pergantian akun SPA tidak memakai identitas lama.
 */
export async function ensureSupabaseRealtimeAuth(
  preferredRole?: "USER" | "OWNER"
): Promise<{ rlsEnabled: boolean; actor: { type: "USER" | "OWNER"; id: string } | null }> {
  const client = getSupabaseBrowserClient();
  if (!client) {
    return { rlsEnabled: false, actor: null };
  }

  try {
    const query = preferredRole ? `?role=${preferredRole}` : "";
    const res = await fetch(`/api/chat/realtime-token${query}`, { cache: "no-store" });
    if (!res.ok) {
      return { rlsEnabled: false, actor: null };
    }

    const data = await res.json();
    const token: string | null = data?.token || null;
    const rlsEnabled = Boolean(data?.rlsEnabled && token);
    const actor = data?.actor || null;

    if (token) {
      await client.realtime.setAuth(token);
    }

    return { rlsEnabled, actor };
  } catch (err) {
    console.warn("[Supabase Realtime] Gagal mengambil token autentikasi RLS:", err);
    return { rlsEnabled: false, actor: null };
  }
}

/**
 * Bergabung ke kanal Supabase Realtime `postgres_changes` (INSERT & UPDATE) + Typing Indicator
 * untuk ruang obrolan tertentu. Mengembalikan fungsi cleanup untuk unsubscribe saat unmount.
 */
export function subscribeToChatRoom(options: SubscribeToChatRoomOptions): () => void {
  const {
    roomId,
    preferredRole,
    onMessageInsert,
    onMessageUpdate,
    onTypingChange,
    onStatusChange,
  } = options;

  const client = getSupabaseBrowserClient();
  if (!client || !roomId) {
    onStatusChange?.("DISCONNECTED");
    return () => {};
  }

  let isDisposed = false;
  let activeChannel: RealtimeChannel | null = null;
  let refreshTimer: ReturnType<typeof setInterval> | null = null;

  onStatusChange?.("CONNECTING");

  void (async () => {
    try {
      const authState = await ensureSupabaseRealtimeAuth(preferredRole);
      if (isDisposed) return;

      if (authState.rlsEnabled) {
        refreshTimer = setInterval(() => {
          if (!isDisposed) {
            void ensureSupabaseRealtimeAuth(preferredRole);
          }
        }, REALTIME_TOKEN_REFRESH_MS);
      }

      const channelName = `room:chat_${roomId}`;
      const channel = client.channel(channelName);
      activeChannel = channel;

      // 1. Postgres Changes INSERT: Pesan baru tersimpan di database PostgreSQL Supabase
      channel.on(
        "postgres_changes",
        {
          event: "INSERT",
          schema: "public",
          table: "ChatMessage",
          filter: `room_id=eq.${roomId}`,
        },
        (payload) => {
          if (payload?.new) {
            onMessageInsert(payload.new as RealtimeChatMessage);
          }
        }
      );

      // 2. Postgres Changes UPDATE: Real-Time Read Receipts (is_read & read_at)
      channel.on(
        "postgres_changes",
        {
          event: "UPDATE",
          schema: "public",
          table: "ChatMessage",
          filter: `room_id=eq.${roomId}`,
        },
        (payload) => {
          if (payload?.new && onMessageUpdate) {
            onMessageUpdate(payload.new as RealtimeChatMessage);
          }
        }
      );

      // 3. Fallback Broadcast hanya didaftarkan jika RLS/JWT belum aktif
      //    untuk mencegah injeksi pesan palsu saat mode LIVE + RLS aktif.
      if (!authState.rlsEnabled) {
        channel.on("broadcast", { event: "new_message" }, (event) => {
          if (event?.payload) {
            onMessageInsert(event.payload as RealtimeChatMessage);
          }
        });
      }

      // 4. Typing Indicator (ephemeral broadcast tanpa membebani DB)
      channel.on("broadcast", { event: "typing" }, (event) => {
        if (event?.payload && onTypingChange) {
          onTypingChange(event.payload as { actorType: "USER" | "OWNER"; isTyping: boolean });
        }
      });

      channel.subscribe((status) => {
        if (isDisposed) return;
        if (status === "SUBSCRIBED") {
          onStatusChange?.(authState.rlsEnabled ? "LIVE" : "FALLBACK");
        } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
          onStatusChange?.("DISCONNECTED");
        }
      });
    } catch (err) {
      console.warn("[Supabase Realtime] Error saat subscribe ke room:", err);
      if (!isDisposed) {
        onStatusChange?.("DISCONNECTED");
      }
    }
  })();

  return () => {
    isDisposed = true;
    if (refreshTimer) {
      clearInterval(refreshTimer);
    }
    if (activeChannel) {
      try {
        client.removeChannel(activeChannel);
      } catch {
        // Abaikan error saat teardown channel
      }
    }
  };
}

/**
 * Berlangganan perubahan daftar ChatRoom secara real-time (unread count & last message preview).
 */
export function subscribeToUserChatRooms(params: {
  actorType: "USER" | "OWNER";
  actorId: string;
  onRoomUpdate: (room: Record<string, unknown>) => void;
}): () => void {
  const client = getSupabaseBrowserClient();
  if (!client || !params.actorId) {
    return () => {};
  }

  let isDisposed = false;
  let activeChannel: RealtimeChannel | null = null;
  let refreshTimer: ReturnType<typeof setInterval> | null = null;
  const filterColumn = params.actorType === "USER" ? "user_id" : "owner_id";

  void (async () => {
    try {
      const authState = await ensureSupabaseRealtimeAuth(params.actorType);
      if (isDisposed) return;

      if (authState.rlsEnabled) {
        refreshTimer = setInterval(() => {
          if (!isDisposed) {
            void ensureSupabaseRealtimeAuth(params.actorType);
          }
        }, REALTIME_TOKEN_REFRESH_MS);
      }

      const channel = client.channel(`rooms:${params.actorType}:${params.actorId}`);
      activeChannel = channel;

      channel
        .on(
          "postgres_changes",
          {
            event: "*",
            schema: "public",
            table: "ChatRoom",
            filter: `${filterColumn}=eq.${params.actorId}`,
          },
          (payload) => {
            if (payload?.new) {
              params.onRoomUpdate(payload.new as Record<string, unknown>);
            }
          }
        )
        .subscribe();
    } catch (err) {
      console.warn("[Supabase Realtime] Gagal subscribe daftar rooms:", err);
    }
  })();

  return () => {
    isDisposed = true;
    if (refreshTimer) {
      clearInterval(refreshTimer);
    }
    if (activeChannel) {
      try {
        client.removeChannel(activeChannel);
      } catch {
        // Abaikan error teardown
      }
    }
  };
}

/**
 * Mengirimkan sinyal indikator sedang mengetik (ephemeral broadcast) ke partisipan lain di room.
 */
export async function sendTypingIndicator(
  roomId: string,
  actorType: "USER" | "OWNER",
  isTyping: boolean
): Promise<void> {
  const client = getSupabaseBrowserClient();
  if (!client || !roomId) return;

  try {
    const channelName = `room:chat_${roomId}`;
    const channel = client.channel(channelName);
    await channel.send({
      type: "broadcast",
      event: "typing",
      payload: { actorType, isTyping },
    });
  } catch {
    // Abaikan error sinyal typing sementara
  }
}

/**
 * Fallback broadcast pesan ke channel apabila SUPABASE_JWT_SECRET / Postgres Changes belum diaktifkan.
 */
export async function broadcastChatMessage(roomId: string, message: unknown): Promise<void> {
  const client = getSupabaseBrowserClient();
  if (!client || !roomId) return;

  try {
    const channelName = `room:chat_${roomId}`;
    const channel = client.channel(channelName);
    await channel.send({
      type: "broadcast",
      event: "new_message",
      payload: message,
    });
  } catch (err) {
    console.warn("[Supabase Realtime] Gagal mengirim broadcast chat:", err);
  }
}

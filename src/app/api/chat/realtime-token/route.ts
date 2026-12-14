import { NextRequest, NextResponse } from "next/server";
import { getChatActorFromRequest } from "@/lib/chat-auth";
import { signSupabaseRealtimeToken } from "@/lib/supabase-auth";

/**
 * GET /api/chat/realtime-token
 * Menerbitkan Custom JWT untuk autentikasi Supabase Realtime (`setAuth`)
 * agar kebijakan Row Level Security (RLS) pada tabel ChatRoom dan ChatMessage terpenuhi.
 */
export async function GET(request: NextRequest) {
  try {
    const roleParam = request.nextUrl.searchParams.get("role")?.toUpperCase();
    const preferredRole =
      roleParam === "USER" || roleParam === "OWNER" ? roleParam : undefined;

    const actor = await getChatActorFromRequest(request, preferredRole);
    if (!actor) {
      return NextResponse.json(
        {
          success: false,
          error: "Unauthorized: Silakan login terlebih dahulu untuk mengakses token Realtime.",
        },
        { status: 401 }
      );
    }

    const token = await signSupabaseRealtimeToken({
      actorType: actor.type,
      actorId: actor.id,
    });

    return NextResponse.json(
      {
        success: true,
        token,
        rlsEnabled: Boolean(token),
        actor: {
          type: actor.type,
          id: actor.id,
        },
      },
      { status: 200 }
    );
  } catch (error) {
    console.error("Gagal menerbitkan token Supabase Realtime:", error);
    return NextResponse.json(
      { success: false, error: "Terjadi kesalahan internal saat menerbitkan token Realtime." },
      { status: 500 }
    );
  }
}

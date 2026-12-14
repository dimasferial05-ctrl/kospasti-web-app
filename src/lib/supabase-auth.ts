import { SignJWT } from "jose";

export interface SupabaseRealtimeTokenParams {
  actorType: "USER" | "OWNER";
  actorId: string;
}

/**
 * Mengambil Supabase JWT Secret dari environment variable.
 * Mengembalikan null jika belum dikonfigurasi (aman untuk fallback saat development).
 */
export function getSupabaseJwtSecret(): string | null {
  const secret = process.env.SUPABASE_JWT_SECRET?.trim();
  return secret || null;
}

/**
 * Menandatangani Custom JWT kompatibel dengan Supabase Auth & Row Level Security (RLS).
 * Token ini digunakan oleh browser client melalui `supabase.realtime.setAuth(token)`
 * sehingga fungsi `auth.jwt()` di PostgreSQL dapat membaca `app_actor_type` dan `app_actor_id`.
 */
export async function signSupabaseRealtimeToken(
  params: SupabaseRealtimeTokenParams
): Promise<string | null> {
  const secret = getSupabaseJwtSecret();
  if (!secret) {
    return null;
  }

  const secretKey = new TextEncoder().encode(secret);

  return new SignJWT({
    aud: "authenticated",
    role: "authenticated",
    sub: params.actorId,
    app_actor_type: params.actorType,
    app_actor_id: params.actorId,
  })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuedAt()
    .setExpirationTime("2h")
    .sign(secretKey);
}

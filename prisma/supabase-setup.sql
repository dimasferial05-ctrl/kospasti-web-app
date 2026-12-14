-- =============================================================================
-- KosPasti Supabase PostgreSQL Setup (PostGIS, Realtime Postgres Changes, & RLS)
-- Bersifat idempoten: aman dijalankan berulang kali melalui SQL Editor Supabase
-- maupun via script `npx tsx prisma/apply-supabase-sql.ts`
-- =============================================================================

-- 1. Aktifkan ekstensi PostGIS sebagai fondasi single-database untuk komputasi geospasial
CREATE EXTENSION IF NOT EXISTS postgis;

-- 2. Pastikan REPLICA IDENTITY FULL aktif agar event UPDATE (is_read, read_at, unread_count)
--    pada Postgres Changes mengirimkan seluruh kolom baris ke klien Supabase Realtime
ALTER TABLE "ChatMessage" REPLICA IDENTITY FULL;
ALTER TABLE "ChatRoom" REPLICA IDENTITY FULL;

-- 3. Daftarkan tabel ChatMessage dan ChatRoom ke publikasi supabase_realtime (jika belum terdaftar)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'ChatMessage'
    ) THEN
      ALTER PUBLICATION supabase_realtime ADD TABLE "ChatMessage";
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'ChatRoom'
    ) THEN
      ALTER PUBLICATION supabase_realtime ADD TABLE "ChatRoom";
    END IF;
  END IF;
END $$;

-- 4. Aktifkan Row Level Security (RLS) pada tabel ChatRoom dan ChatMessage
ALTER TABLE "ChatRoom" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ChatMessage" ENABLE ROW LEVEL SECURITY;

-- 5. Kebijakan RLS untuk ChatRoom:
--    Hanya penyewa (USER) atau pemilik kos (OWNER) yang sesuai dengan klaim JWT Supabase
--    (`app_actor_type` dan `app_actor_id`) yang dapat membaca / berlangganan Realtime ChatRoom miliknya.
DROP POLICY IF EXISTS "Partisipan dapat melihat ChatRoom miliknya" ON "ChatRoom";
CREATE POLICY "Partisipan dapat melihat ChatRoom miliknya"
ON "ChatRoom"
FOR SELECT
TO authenticated
USING (
  (
    (auth.jwt() ->> 'app_actor_type') = 'USER'
    AND user_id = (auth.jwt() ->> 'app_actor_id')
  )
  OR
  (
    (auth.jwt() ->> 'app_actor_type') = 'OWNER'
    AND owner_id = (auth.jwt() ->> 'app_actor_id')
  )
);

-- 6. Kebijakan RLS untuk ChatMessage:
--    Hanya partisipan dari ChatRoom terkait yang dapat membaca / berlangganan event Realtime pesan.
DROP POLICY IF EXISTS "Partisipan dapat membaca ChatMessage di room miliknya" ON "ChatMessage";
CREATE POLICY "Partisipan dapat membaca ChatMessage di room miliknya"
ON "ChatMessage"
FOR SELECT
TO authenticated
USING (
  EXISTS (
    SELECT 1 FROM "ChatRoom" cr
    WHERE cr.id = "ChatMessage".room_id
    AND (
      ((auth.jwt() ->> 'app_actor_type') = 'USER' AND cr.user_id = (auth.jwt() ->> 'app_actor_id'))
      OR
      ((auth.jwt() ->> 'app_actor_type') = 'OWNER' AND cr.owner_id = (auth.jwt() ->> 'app_actor_id'))
    )
  )
);

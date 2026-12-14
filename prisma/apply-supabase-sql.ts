import fs from "fs";
import path from "path";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

async function main() {
  const sqlPath = path.join(process.cwd(), "prisma", "supabase-setup.sql");
  if (!fs.existsSync(sqlPath)) {
    throw new Error(`File SQL tidak ditemukan: ${sqlPath}`);
  }

  const sql = fs.readFileSync(sqlPath, "utf-8");

  // Pisahkan statement berdasarkan blok DO $$ ... $$; atau titik koma standar
  // Jalankan seluruh script dalam satu eksekusi atau per bagian aman
  console.log("🚀 Menjalankan konfigurasi SQL Supabase (PostGIS, Realtime Publication, & RLS)...");

  // Pecah statement secara aman agar kompatibel dengan PostgreSQL prepared protocol
  const statements: string[] = [];
  let buffer = "";
  let inDollarBlock = false;

  for (const line of sql.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("--")) continue;

    buffer += line + "\n";

    if (trimmed.includes("DO $$")) {
      inDollarBlock = true;
    }

    if (inDollarBlock) {
      if (trimmed.endsWith("END $$;")) {
        statements.push(buffer.trim());
        buffer = "";
        inDollarBlock = false;
      }
    } else if (trimmed.endsWith(";")) {
      statements.push(buffer.trim());
      buffer = "";
    }
  }

  if (buffer.trim()) {
    statements.push(buffer.trim());
  }

  for (const stmt of statements) {
    await prisma.$executeRawUnsafe(stmt);
  }

  console.log("✅ Konfigurasi PostGIS, Realtime Postgres Changes, dan RLS berhasil diterapkan!");
}

main()
  .catch((err) => {
    console.error("❌ Gagal menerapkan konfigurasi SQL Supabase:", err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });

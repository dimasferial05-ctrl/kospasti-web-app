import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "fs";
import path from "path";
import { NextRequest } from "next/server";
import { validateMidtransConfig } from "@/lib/midtrans";
import { POST as simulatePayment } from "@/app/api/bookings/[id]/pay/route";

vi.mock("next/headers", () => ({
  cookies: vi.fn(),
}));

function collectSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectSourceFiles(fullPath));
    } else if (/\.(ts|tsx|js|jsx)$/.test(entry.name)) {
      results.push(fullPath);
    }
  }
  return results;
}

describe("Midtrans Snap & Iris Environment Standardization (#463)", () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  describe("1. Kelengkapan & Default Sandbox di .env.example", () => {
    const envExamplePath = path.join(process.cwd(), ".env.example");
    const envContent = fs.readFileSync(envExamplePath, "utf-8");

    it("mendokumentasikan seluruh variabel Midtrans Snap dan Midtrans Iris", () => {
      const requiredKeys = [
        "MIDTRANS_SERVER_KEY=",
        "NEXT_PUBLIC_MIDTRANS_CLIENT_KEY=",
        "MIDTRANS_IS_PRODUCTION=",
        "NEXT_PUBLIC_MIDTRANS_IS_PRODUCTION=",
        "MIDTRANS_SIGNATURE_KEY=",
        "IRIS_API_KEY=",
        "IRIS_IS_PRODUCTION=",
        "IRIS_SIMULATION=",
        "ENABLE_PAYMENT_SIMULATION=",
      ];

      for (const key of requiredKeys) {
        expect(envContent).toContain(key);
      }
    });

    it("menggunakan default mode Sandbox & menonaktifkan simulasi pembayaran", () => {
      expect(envContent).toContain('MIDTRANS_IS_PRODUCTION="false"');
      expect(envContent).toContain('NEXT_PUBLIC_MIDTRANS_IS_PRODUCTION="false"');
      expect(envContent).toContain('IRIS_IS_PRODUCTION="false"');
      expect(envContent).toContain('ENABLE_PAYMENT_SIMULATION="false"');
    });
  });

  describe("2. Zero Secret Exposure (Audit Prefix NEXT_PUBLIC_)", () => {
    const forbiddenPublicSecrets = [
      "NEXT_PUBLIC_MIDTRANS_SERVER_KEY",
      "NEXT_PUBLIC_MIDTRANS_SIGNATURE_KEY",
      "NEXT_PUBLIC_IRIS_API_KEY",
    ];

    it("tidak mencantumkan kredensial rahasia dengan prefix NEXT_PUBLIC_ di .env.example", () => {
      const envContent = fs.readFileSync(path.join(process.cwd(), ".env.example"), "utf-8");
      for (const forbidden of forbiddenPublicSecrets) {
        expect(envContent).not.toContain(`${forbidden}=`);
      }
    });

    it("tidak mereferensikan kredensial rahasia berawalan NEXT_PUBLIC_ di seluruh src/", () => {
      const srcFiles = collectSourceFiles(path.join(process.cwd(), "src"));
      expect(srcFiles.length).toBeGreaterThan(0);

      for (const filePath of srcFiles) {
        const content = fs.readFileSync(filePath, "utf-8");
        for (const forbidden of forbiddenPublicSecrets) {
          expect(content, `${filePath} mengandung ${forbidden}`).not.toContain(forbidden);
        }
      }
    });
  });

  describe("3. Validasi Konsistensi Mode Sandbox vs Production (validateMidtransConfig)", () => {
    it("lolos pada konfigurasi Sandbox yang konsisten", () => {
      process.env.MIDTRANS_IS_PRODUCTION = "false";
      process.env.NEXT_PUBLIC_MIDTRANS_IS_PRODUCTION = "false";
      process.env.MIDTRANS_SERVER_KEY = "SB-Mid-server-sandbox-key";
      process.env.NEXT_PUBLIC_MIDTRANS_CLIENT_KEY = "SB-Mid-client-sandbox-key";

      const result = validateMidtransConfig();
      expect(result.isProduction).toBe(false);
      expect(result.warnings).toHaveLength(0);
    });

    it("menolak jika MIDTRANS_IS_PRODUCTION=true tetapi memakai MIDTRANS_SERVER_KEY Sandbox", () => {
      process.env.MIDTRANS_IS_PRODUCTION = "true";
      process.env.NEXT_PUBLIC_MIDTRANS_IS_PRODUCTION = "true";
      process.env.MIDTRANS_SERVER_KEY = "SB-Mid-server-sandbox-key";
      process.env.NEXT_PUBLIC_MIDTRANS_CLIENT_KEY = "Mid-client-prod-key";

      expect(() => validateMidtransConfig()).toThrow(/Sandbox/i);
    });

    it("menolak jika MIDTRANS_IS_PRODUCTION=true tetapi memakai CLIENT_KEY Sandbox", () => {
      process.env.MIDTRANS_IS_PRODUCTION = "true";
      process.env.NEXT_PUBLIC_MIDTRANS_IS_PRODUCTION = "true";
      process.env.MIDTRANS_SERVER_KEY = "Mid-server-prod-key";
      process.env.NEXT_PUBLIC_MIDTRANS_CLIENT_KEY = "SB-Mid-client-sandbox-key";

      expect(() => validateMidtransConfig()).toThrow(/Sandbox/i);
    });

    it("menolak jika MIDTRANS_IS_PRODUCTION=false tetapi memakai MIDTRANS_SERVER_KEY Production", () => {
      process.env.MIDTRANS_IS_PRODUCTION = "false";
      process.env.NEXT_PUBLIC_MIDTRANS_IS_PRODUCTION = "false";
      process.env.MIDTRANS_SERVER_KEY = "Mid-server-prod-key";
      process.env.NEXT_PUBLIC_MIDTRANS_CLIENT_KEY = "SB-Mid-client-sandbox-key";

      expect(() => validateMidtransConfig()).toThrow(/Production/i);
    });

    it("menolak jika MIDTRANS_IS_PRODUCTION tidak sinkron dengan NEXT_PUBLIC_MIDTRANS_IS_PRODUCTION", () => {
      process.env.MIDTRANS_IS_PRODUCTION = "true";
      process.env.NEXT_PUBLIC_MIDTRANS_IS_PRODUCTION = "false";
      process.env.MIDTRANS_SERVER_KEY = "Mid-server-prod-key";
      process.env.NEXT_PUBLIC_MIDTRANS_CLIENT_KEY = "Mid-client-prod-key";

      expect(() => validateMidtransConfig()).toThrow(/tidak sinkron/i);
    });
  });

  describe("4. Production Guard Endpoint Simulasi (/api/bookings/[id]/pay)", () => {
    it("mengembalikan HTTP 404 pada NODE_ENV=production meskipun ENABLE_PAYMENT_SIMULATION=true", async () => {
      (process.env as Record<string, string | undefined>).NODE_ENV = "production";
      process.env.ENABLE_PAYMENT_SIMULATION = "true";

      const req = new NextRequest("http://localhost:3000/api/bookings/bkg-1/pay", {
        method: "POST",
      });
      const res = await simulatePayment(req, { params: Promise.resolve({ id: "bkg-1" }) });
      const data = await res.json();

      expect(res.status).toBe(404);
      expect(data.success).toBe(false);
    });
  });
});

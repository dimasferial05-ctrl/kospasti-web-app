import { describe, it, expect, vi, beforeEach } from "vitest";
import React from "react";
import fs from "fs";
import path from "path";
import { renderToStaticMarkup } from "react-dom/server";
import CheckoutPage from "../src/app/checkout/[bookingId]/page";
import {
  isBookingPaidStatus,
  isBookingCancelledStatus,
  getSnapNoticeMessage,
  createStatusPoller,
} from "../src/lib/checkout-status";

// Mock next/navigation
const mockPush = vi.fn();
const mockReplace = vi.fn();
vi.mock("next/navigation", () => ({
  useParams: () => ({ bookingId: "booking-uuid-123" }),
  useRouter: () => ({
    push: mockPush,
    replace: mockReplace,
  }),
}));

describe("Checkout Page Component (/checkout/[bookingId])", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("memiliki direktif 'use client' di baris paling awal file", () => {
    const filePath = path.resolve(
      __dirname,
      "../src/app/checkout/[bookingId]/page.tsx"
    );
    const content = fs.readFileSync(filePath, "utf-8");
    const firstLine = content.trim().split("\n")[0].trim();
    expect(firstLine).toMatch(/^["']use client["'];?$/);
  });

  it("merender antarmuka resmi Midtrans Snap, garansi escrow 12 jam, dan tombol cek status manual", () => {
    const html = renderToStaticMarkup(<CheckoutPage />);

    // Header & Badge Midtrans Snap (tanpa QRIS statis tiruan)
    expect(html).toContain("Midtrans Snap");
    expect(html).toContain("Pembayaran DP Kos");
    expect(html).toContain("Garansi Escrow 12 Jam");
    expect(html).not.toContain("NMID: ID1020000123456");

    // Booking Reference ID
    expect(html).toContain("booking-uuid-123");

    // Tombol pembayaran resmi Midtrans & tombol cek status manual
    expect(html).toContain("Bayar DP Sekarang");
    expect(html).toContain("Periksa Status Pembayaran");

    // Panduan Pembayaran
    expect(html).toContain("Panduan Pembayaran:");
  });

  it("tidak lagi merender QRIS statis tiruan maupun emoji mentah", () => {
    const filePath = path.resolve(
      __dirname,
      "../src/app/checkout/[bookingId]/page.tsx"
    );
    const content = fs.readFileSync(filePath, "utf-8");

    expect(content).not.toContain("<QrCode");
    expect(content).not.toContain("NMID: ID1020000123456");
    expect(content).not.toContain("⚡");
    expect(content).not.toContain("<img");
  });

  it("memiliki mekanisme polling status setelah onSuccess/onPending/onClose tanpa menandai onClose sebagai error", () => {
    const filePath = path.resolve(
      __dirname,
      "../src/app/checkout/[bookingId]/page.tsx"
    );
    const content = fs.readFileSync(filePath, "utf-8");

    expect(content).toContain('startStatusPolling("SUCCESS")');
    expect(content).toContain('startStatusPolling("PENDING")');
    expect(content).toContain('startStatusPolling("CLOSED")');
    expect(content).toContain("handleCheckStatus");

    // Pastikan helper status checkout mengenali seluruh status lunas dan pesan onClose
    expect(isBookingPaidStatus("PAID")).toBe(true);
    expect(isBookingPaidStatus("APPROVED")).toBe(true);
    expect(isBookingPaidStatus("COMPLETED")).toBe(true);
    expect(isBookingPaidStatus("PAYOUT_PAID")).toBe(true);
    expect(isBookingPaidStatus("PENDING")).toBe(false);
    expect(isBookingCancelledStatus("CANCELLED")).toBe(true);

    const closedNotice = getSnapNoticeMessage("CLOSED");
    expect(closedNotice.title).toContain("Ditutup");
    expect(closedNotice.description).toContain("Periksa Status Pembayaran");

    const successNotice = getSnapNoticeMessage("SUCCESS");
    expect(successNotice.title).toContain("Menyinkronkan");
  });

  it("memiliki logika status loading (isProcessing) dan integrasi Midtrans Snap", () => {
    const filePath = path.resolve(
      __dirname,
      "../src/app/checkout/[bookingId]/page.tsx"
    );
    const content = fs.readFileSync(filePath, "utf-8");

    // State & Router setup
    expect(content).toContain("isProcessing");
    expect(content).toContain("setIsProcessing");
    expect(content).toContain("useRouter");
    expect(content).toContain("useParams");

    // Logika handlePay & Snap Token
    expect(content).toContain("handlePay");
    expect(content).toContain("fetch(`/api/bookings/${bookingId}/snap-token`");
    expect(content).toContain("window.snap.pay");

    // Tombol dinamis & disabled saat processing, persetujuan belum dicentang, atau pesanan dibatalkan
    expect(content).toMatch(/disabled=\{isProcessing(\s*\|\|\s*!isAgreedToTerms)?(\s*\|\|\s*isCancelledBooking)?\}/);
    expect(content).toContain("Memproses...");
  });

  it("memiliki struktur styling yang rapi dan terpusat (centered card)", () => {
    const filePath = path.resolve(
      __dirname,
      "../src/app/checkout/[bookingId]/page.tsx"
    );
    const content = fs.readFileSync(filePath, "utf-8");

    expect(content).toContain("min-h-screen");
    expect(content).toContain("flex");
    expect(content).toContain("items-center");
    expect(content).toContain("justify-center");
    expect(content).toContain("rounded-2xl");
  });

  it("memiliki layout Split-View (Epic 6) dua kolom dan Ringkasan Pesanan pada layar desktop dengan rincian biaya transparan", () => {
    const filePath = path.resolve(
      __dirname,
      "../src/app/checkout/[bookingId]/page.tsx"
    );
    const content = fs.readFileSync(filePath, "utf-8");

    // Acceptance Criteria 1: Kontainer dilebarkan ke max-w-5xl
    expect(content).toContain("max-w-5xl mx-auto");

    // Acceptance Criteria 2: Grid dua kolom pada desktop
    expect(content).toContain("grid grid-cols-1 lg:grid-cols-2 gap-6 lg:gap-12 items-start");

    // Acceptance Criteria 3: Bagian Ringkasan Pesanan di sebelah kiri dengan rincian harga (Issue #166)
    expect(content).toContain("Ringkasan Pesanan");
    expect(content).toContain("ID Booking");
    expect(content).toContain("Tipe Pembayaran");
    expect(content).toContain("Booking Fee (Escrow)");
    expect(content).toContain("Biaya Sewa Kos");
    expect(content).toContain("Biaya Layanan / Admin");
    expect(content).toContain("Total Tagihan");

    // Acceptance Criteria 4: Kolom kanan QRIS Card proporsional
    expect(content).toContain("w-full max-w-md mx-auto lg:max-w-none");

    // Acceptance Criteria 5: Panduan Pembayaran di kolom kiri
    expect(content).toContain("Panduan Pembayaran:");
  });

  it("menggunakan notifikasi inline modern dan tidak menggunakan dialog bawaan browser alert() (Issue #330)", () => {
    const filePath = path.resolve(
      __dirname,
      "../src/app/checkout/[bookingId]/page.tsx"
    );
    const content = fs.readFileSync(filePath, "utf-8");

    expect(content).toContain("paymentError");
    expect(content).toContain("setPaymentError");
    expect(content).not.toContain("alert(");
    expect(content).toContain('role="alert"');
    expect(content).toContain('aria-live="assertive"');
    expect(content).toContain("Pembayaran Gagal Diproses");
  });

  describe("Behavioral Polling Status (createStatusPoller)", () => {
    it("berhenti otomatis ketika status bertransisi PENDING -> PAID", async () => {
      vi.useFakeTimers();
      try {
        const statuses: Array<"PENDING" | "PAID"> = ["PENDING", "PENDING", "PAID"];
        let callCount = 0;
        const onStop = vi.fn();

        const poller = createStatusPoller({
          intervalMs: 3000,
          maxAttempts: 10,
          checkStatus: async () => statuses[callCount++] ?? "PAID",
          onStop,
        });

        poller.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(callCount).toBe(1);
        expect(onStop).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(3000);
        expect(callCount).toBe(2);
        expect(onStop).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(3000);
        expect(callCount).toBe(3);
        expect(onStop).toHaveBeenCalledTimes(1);

        // Tidak boleh ada request tambahan setelah PAID
        await vi.advanceTimersByTimeAsync(6000);
        expect(callCount).toBe(3);
      } finally {
        vi.useRealTimers();
      }
    });

    it("berhenti otomatis setelah mencapai batas maxAttempts jika tetap PENDING", async () => {
      vi.useFakeTimers();
      try {
        let callCount = 0;
        const onStop = vi.fn();

        const poller = createStatusPoller({
          intervalMs: 3000,
          maxAttempts: 3,
          checkStatus: async () => {
            callCount += 1;
            return "PENDING";
          },
          onStop,
        });

        poller.start();
        await vi.advanceTimersByTimeAsync(15000);

        expect(callCount).toBe(3);
        expect(onStop).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("menghentikan timer dan menandai isCancelled saat poller.stop() dipanggil", async () => {
      vi.useFakeTimers();
      try {
        let callCount = 0;
        let cancelledFlag = false;
        const onStop = vi.fn();

        const poller = createStatusPoller({
          intervalMs: 3000,
          maxAttempts: 5,
          checkStatus: async (isCancelled) => {
            callCount += 1;
            cancelledFlag = isCancelled();
            return "PENDING";
          },
          onStop,
        });

        poller.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(callCount).toBe(1);
        expect(cancelledFlag).toBe(false);

        poller.stop();
        expect(onStop).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(10000);
        expect(callCount).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

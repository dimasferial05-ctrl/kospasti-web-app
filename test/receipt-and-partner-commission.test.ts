import { describe, it, expect, vi, beforeEach } from "vitest";
import React from "react";
import fs from "fs";
import path from "path";
import { renderToStaticMarkup } from "react-dom/server";
import {
  isBookingPaidStatus,
  RECEIPT_PAID_STATUSES,
} from "@/lib/booking-statuses";
import { resolvePayoutMetrics } from "@/lib/payout-metrics";
import { mapBookingToReportItem } from "@/lib/financial-report-generator";
import { PayoutInvoiceModal } from "@/components/partner/PayoutInvoiceModal";
import { GET as getPartnerPayouts } from "@/app/api/partner/payouts/route";
import { cookies } from "next/headers";
import { verifyOwnerToken } from "@/lib/auth";
import { prisma } from "@/lib/prisma";

vi.mock("next/headers", () => ({
  cookies: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({
  verifyOwnerToken: vi.fn(),
}));

describe("Receipt Paid Statuses & Partner Commission Consistency (PAY-11 / #473)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  describe("1. AC #1: Helper isBookingPaidStatus() & Kuitansi Digital (/receipt/[bookingId])", () => {
    it("mengembalikan true untuk seluruh status pasca-pembayaran", () => {
      const expectedPaid = [
        "PAID",
        "APPROVED",
        "ACCEPTED",
        "COMPLETED",
        "PAYOUT_PENDING",
        "PAYOUT_PAID",
        "SUCCESS",
        "CONFIRMED",
      ];

      for (const status of expectedPaid) {
        expect(isBookingPaidStatus(status)).toBe(true);
        expect(isBookingPaidStatus(status.toLowerCase())).toBe(true);
      }

      expect(RECEIPT_PAID_STATUSES).toEqual(
        expect.arrayContaining([
          "PAID",
          "APPROVED",
          "ACCEPTED",
          "COMPLETED",
          "PAYOUT_PENDING",
          "PAYOUT_PAID",
        ])
      );
    });

    it("mengembalikan false untuk status belum bayar / batal / kosong", () => {
      for (const status of [
        "PENDING",
        "CANCELLED",
        "REJECTED",
        "REFUNDED",
        "DISPUTED",
        "",
        null,
        undefined,
      ]) {
        expect(isBookingPaidStatus(status)).toBe(false);
      }
    });

    it("halaman /receipt/[bookingId] menggunakan isBookingPaidStatus dan merender official-signature saat lunas", () => {
      const receiptPath = path.resolve(
        __dirname,
        "../src/app/receipt/[bookingId]/page.tsx"
      );
      const content = fs.readFileSync(receiptPath, "utf-8");

      expect(content).toContain("isBookingPaidStatus(booking.status)");
      expect(content).not.toContain(
        'const isPaid = booking.status === "PAID" || booking.status === "COMPLETED";'
      );
      expect(content).toContain('data-testid="digital-stamp"');
      expect(content).toContain('data-testid="official-signature"');
      expect(content).toContain("KOSPASTI VERIFIED");
      expect(content).toContain("Tertandatangani Secara Digital");
      expect(content).toContain("isPendingPayment");
      expect(content).toContain("STATUS: ${normalizedStatus}");
    });

    it("endpoint GET /api/bookings/[id] menghormati flag booking.is_renewal dari database", () => {
      const routePath = path.resolve(
        __dirname,
        "../src/app/api/bookings/[id]/route.ts"
      );
      const content = fs.readFileSync(routePath, "utf-8");
      expect(content).toContain("Boolean(booking.is_renewal || priorBooking)");
    });
  });

  describe("2. AC #2: Kalkulasi Komisi 5% Awal & 0% Perpanjangan Tanpa Hardcode 0.03", () => {
    it("resolvePayoutMetrics() membaca snapshot komisi 5% untuk booking awal", () => {
      const metrics = resolvePayoutMetrics({
        payout_type: "INITIAL_BOOKING",
        amount: 807500,
        gross_amount: 850000,
        platform_fee: 42500,
        net_amount: 807500,
        commission_rate: 0.05,
        commission_amount: 42500,
      });

      expect(metrics).toEqual({
        gross: 850000,
        fee: 42500,
        net: 807500,
        commissionRate: 0.05,
        commissionPercent: 5,
        isRenewal: false,
      });
    });

    it("resolvePayoutMetrics() membaca komisi 0% untuk perpanjangan bulanan (MONTHLY_RENEWAL / invoice)", () => {
      const metrics = resolvePayoutMetrics({
        payout_type: "MONTHLY_RENEWAL",
        invoice_id: "inv-2",
        amount: 850000,
        gross_amount: 850000,
        platform_fee: 0,
        net_amount: 850000,
      });

      expect(metrics).toEqual({
        gross: 850000,
        fee: 0,
        net: 850000,
        commissionRate: 0,
        commissionPercent: 0,
        isRenewal: true,
      });
    });

    it("resolvePayoutMetrics() tetap memakai commission_rate 5% pada data legacy PostgreSQL meski Booking.commission_amount bernilai @default(0)", () => {
      const metrics = resolvePayoutMetrics({
        payout_type: "INITIAL_BOOKING",
        amount: 2000000,
        gross_amount: 0,
        platform_fee: 0,
        net_amount: 0,
        booking: {
          is_renewal: false,
          commission_rate: 0.05,
          commission_amount: 0,
        },
      });

      expect(metrics).toEqual({
        gross: 2000000,
        fee: 100000,
        net: 1900000,
        commissionRate: 0.05,
        commissionPercent: 5,
        isRenewal: false,
      });
    });

    it("resolvePayoutMetrics() membaca commission_rate & commission_amount dari booking jika platform_fee belum terisi", () => {
      const metrics = resolvePayoutMetrics({
        amount: 1000000,
        booking: {
          is_renewal: false,
          commission_rate: 0.05,
          commission_amount: 50000,
        },
      });

      expect(metrics.gross).toBe(1000000);
      expect(metrics.fee).toBe(50000);
      expect(metrics.net).toBe(950000);
      expect(metrics.commissionPercent).toBe(5);
    });

    it("PayoutInvoiceModal menampilkan potongan 5% untuk booking awal dan 0% untuk perpanjangan bulanan", () => {
      const initialHtml = renderToStaticMarkup(
        React.createElement(PayoutInvoiceModal, {
          isOpen: true,
          onClose: () => {},
          payout: {
            id: "pay-init-1",
            payout_type: "INITIAL_BOOKING",
            amount: 807500,
            gross_amount: 850000,
            platform_fee: 42500,
            net_amount: 807500,
            commission_rate: 0.05,
            status: "PAYOUT_PAID",
            created_at: "2026-12-01T00:00:00Z",
            booking: {
              student_name: "Dimas",
              property: { name: "Kos Melati" },
            },
          },
        })
      );

      expect(initialHtml).toContain("Potongan Komisi Platform KosPasti (5%)");
      expect(initialHtml).toContain("42.500");
      expect(initialHtml).toContain("807.500");

      const renewalHtml = renderToStaticMarkup(
        React.createElement(PayoutInvoiceModal, {
          isOpen: true,
          onClose: () => {},
          payout: {
            id: "pay-ren-1",
            invoice_id: "inv-2",
            payout_type: "MONTHLY_RENEWAL",
            amount: 850000,
            gross_amount: 850000,
            platform_fee: 0,
            net_amount: 850000,
            status: "PAYOUT_PAID",
            created_at: "2026-12-10T00:00:00Z",
            invoice: {
              id: "inv-2",
              invoice_number: "INV-202612-001",
              month_period: 2,
              booking: {
                student_name: "Dimas",
                property: { id: "prop-1", name: "Kos Melati" },
              },
            },
          },
        })
      );

      expect(renewalHtml).toContain("Potongan Komisi Platform KosPasti (0%)");
      expect(renewalHtml).toContain("Perpanjangan Bulanan");
      expect(renewalHtml).toContain("Kos Melati");
      expect(renewalHtml).toContain("850.000");
    });

    it("GET /api/partner/payouts menyertakan relasi invoice dan mengekspos commission_rate & commission_amount", async () => {
      vi.mocked(cookies).mockResolvedValue({
        get: vi.fn().mockReturnValue({ value: "valid-token" }),
      } as never);
      vi.mocked(verifyOwnerToken).mockResolvedValue({
        ownerId: "owner-1",
      } as never);

      vi.spyOn(prisma.payout, "findMany").mockResolvedValueOnce([
        {
          id: "pay-inv-1",
          booking_id: null,
          invoice_id: "inv-10",
          payout_type: "MONTHLY_RENEWAL",
          amount: 850000,
          gross_amount: 850000,
          platform_fee: 0,
          net_amount: 850000,
          status: "PAYOUT_PENDING",
          created_at: new Date("2026-12-12T00:00:00Z"),
          booking: null,
          invoice: {
            id: "inv-10",
            invoice_number: "INV-202612-010",
            month_period: 2,
            booking: {
              student_name: "Budi",
              property: { id: "p-1", name: "Kos Subang" },
            },
          },
          batch: {
            id: "batch-1",
            batch_code: "BATCH-202612-OWN1-AB12",
            status: "BATCH_PENDING",
          },
        },
      ] as never);

      const res = await getPartnerPayouts();
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.data[0].commission_rate).toBe(0);
      expect(body.data[0].commission_amount).toBe(0);
      expect(body.data[0].invoice.invoice_number).toBe("INV-202612-010");
      expect(body.data[0].batch.batch_code).toBe("BATCH-202612-OWN1-AB12");
    });

    it("mapBookingToReportItem memakai booking.commission_amount saat payout belum terbentuk", () => {
      const item = mapBookingToReportItem({
        id: "book-1",
        student_name: "Ani",
        amount: 1000000,
        commission_amount: 50000,
        status: "APPROVED",
        move_in_date: "2026-12-15T00:00:00Z",
        created_at: "2026-12-10T00:00:00Z",
        property: { id: "p-1", name: "Kos Putri" },
      });

      expect(item.admin_fee).toBe(50000);
      expect(item.net_amount).toBe(950000);
    });

    it("tidak ada hardcode 0.03 pada UI dasbor mitra dan API payout mitra", () => {
      const filesToCheck = [
        "../src/app/partner/dashboard/payouts/page.tsx",
        "../src/components/partner/PayoutInvoiceModal.tsx",
        "../src/app/api/partner/payouts/route.ts",
      ];

      for (const relPath of filesToCheck) {
        const content = fs.readFileSync(path.resolve(__dirname, relPath), "utf-8");
        expect(content).not.toContain("0.03");
      }
    });
  });
});

import { describe, it, expect } from "vitest";
import {
  SERVICE_FEE,
  INITIAL_COMMISSION_RATE,
  RENEWAL_COMMISSION_RATE,
  calculateBookingFinancials,
  calculatePlatformCommission,
} from "@/lib/midtrans";

describe("Kalkulator Monetisasi KosPasti (#465 - PAY-03)", () => {
  it("mendefinisikan konstanta tarif sesuai kebijakan monetisasi baru", () => {
    expect(INITIAL_COMMISSION_RATE).toBe(0.05);
    expect(RENEWAL_COMMISSION_RATE).toBe(0);
    expect(SERVICE_FEE).toBe(5000);
  });

  it("AC #1: Booking awal sewa Rp850.000 menghasilkan total bayar Rp855.000, komisi Rp42.500 (5%), dan net pemilik Rp807.500", () => {
    const result = calculateBookingFinancials({
      rentPrice: 850000,
      isRenewal: false,
    });

    expect(result.rentPrice).toBe(850000);
    expect(result.serviceFee).toBe(5000);
    expect(result.securityDeposit).toBe(0);
    expect(result.totalTenantAmount).toBe(855000);
    expect(result.commissionRate).toBe(0.05);
    expect(result.commissionAmount).toBe(42500);
    expect(result.netOwnerAmount).toBe(807500);
  });

  it("AC #2: Perpanjangan bulanan sewa Rp850.000 menghasilkan total bayar Rp855.000, komisi Rp0 (0%), dan net pemilik Rp850.000", () => {
    const result = calculateBookingFinancials({
      rentPrice: 850000,
      isRenewal: true,
    });

    expect(result.rentPrice).toBe(850000);
    expect(result.serviceFee).toBe(5000);
    expect(result.securityDeposit).toBe(0);
    expect(result.totalTenantAmount).toBe(855000);
    expect(result.commissionRate).toBe(0);
    expect(result.commissionAmount).toBe(0);
    expect(result.netOwnerAmount).toBe(850000);
  });

  it("tidak memotong komisi dari uang deposit jaminan (security_deposit)", () => {
    const result = calculateBookingFinancials({
      rentPrice: 850000,
      isRenewal: false,
      securityDeposit: 200000,
    });

    expect(result.totalTenantAmount).toBe(1055000);
    expect(result.commissionAmount).toBe(42500);
    expect(result.netOwnerAmount).toBe(807500);
  });

  it("aman menangani nilai sewa 0 atau negatif tanpa menghasilkan nominal minus", () => {
    const result = calculateBookingFinancials({
      rentPrice: -1000,
      isRenewal: false,
    });

    expect(result.rentPrice).toBe(0);
    expect(result.totalTenantAmount).toBe(5000);
    expect(result.commissionAmount).toBe(0);
    expect(result.netOwnerAmount).toBe(0);

    const legacyHelper = calculatePlatformCommission(850000);
    expect(legacyHelper.platformFee).toBe(42500);
    expect(legacyHelper.netAmount).toBe(807500);
  });
});

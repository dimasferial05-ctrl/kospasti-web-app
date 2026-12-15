/**
 * Helper terpusat untuk menghitung dan menormalisasi rincian komisi payout mitra.
 * Modul ini pure TypeScript (aman di-import oleh Server Route Handlers maupun Client Components)
 * sehingga tidak ada hardcode tarif komisi yang tersebar di komponen UI.
 */

export const PAYOUT_INITIAL_COMMISSION_RATE = 0.05;
export const PAYOUT_RENEWAL_COMMISSION_RATE = 0;

export interface PayoutMetricsInput {
  payout_type?: string | null;
  invoice_id?: string | null;
  amount?: number | null;
  gross_amount?: number | null;
  platform_fee?: number | null;
  net_amount?: number | null;
  commission_rate?: number | null;
  commission_amount?: number | null;
  booking?: {
    is_renewal?: boolean | null;
    commission_rate?: number | null;
    commission_amount?: number | null;
  } | null;
}

export interface ResolvedPayoutMetrics {
  gross: number;
  fee: number;
  net: number;
  commissionRate: number;
  commissionPercent: number;
  isRenewal: boolean;
}

export function resolvePayoutMetrics(p: PayoutMetricsInput): ResolvedPayoutMetrics {
  const isRenewal =
    p.payout_type === "MONTHLY_RENEWAL" ||
    Boolean(p.booking?.is_renewal) ||
    Boolean(p.invoice_id);

  const gross = (p.gross_amount ?? 0) > 0 ? p.gross_amount! : p.amount || 0;
  const hasExplicitBreakdown =
    (p.gross_amount ?? 0) > 0 && (p.net_amount ?? 0) > 0;

  let fee: number;
  if (
    typeof p.platform_fee === "number" &&
    (hasExplicitBreakdown || p.platform_fee > 0 || isRenewal)
  ) {
    fee = Math.max(0, p.platform_fee);
  } else if (typeof p.commission_amount === "number") {
    fee = Math.max(0, p.commission_amount);
  } else if (typeof p.booking?.commission_amount === "number") {
    fee = Math.max(0, p.booking.commission_amount);
  } else if (typeof p.commission_rate === "number") {
    fee = Math.max(0, Math.round(gross * p.commission_rate));
  } else if (typeof p.booking?.commission_rate === "number") {
    fee = Math.max(0, Math.round(gross * p.booking.commission_rate));
  } else {
    const fallbackRate = isRenewal
      ? PAYOUT_RENEWAL_COMMISSION_RATE
      : PAYOUT_INITIAL_COMMISSION_RATE;
    fee = Math.max(0, Math.round(gross * fallbackRate));
  }

  const net =
    (p.net_amount ?? 0) > 0 ? p.net_amount! : Math.max(0, gross - fee);

  let commissionRate: number;
  if (
    typeof p.commission_rate === "number" &&
    (gross === 0 || Math.round(gross * p.commission_rate) === fee)
  ) {
    commissionRate = p.commission_rate;
  } else if (
    typeof p.booking?.commission_rate === "number" &&
    (gross === 0 || Math.round(gross * p.booking.commission_rate) === fee)
  ) {
    commissionRate = p.booking.commission_rate;
  } else if (gross > 0) {
    commissionRate = Number((fee / gross).toFixed(4));
  } else {
    commissionRate = isRenewal
      ? PAYOUT_RENEWAL_COMMISSION_RATE
      : PAYOUT_INITIAL_COMMISSION_RATE;
  }

  return {
    gross,
    fee,
    net,
    commissionRate,
    commissionPercent: Math.round(commissionRate * 100),
    isRenewal,
  };
}

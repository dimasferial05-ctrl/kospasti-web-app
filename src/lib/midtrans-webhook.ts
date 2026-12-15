import { SERVICE_FEE, type EvaluatedMidtransStatus } from "@/lib/midtrans";

export const BOOKING_POST_PAID_STATUSES = [
  "PAID",
  "SUCCESS",
  "CONFIRMED",
  "ACCEPTED",
  "APPROVED",
  "COMPLETED",
  "PAYOUT_PENDING",
  "PAYOUT_PAID",
] as const;

export const BOOKING_REFUNDABLE_STATUSES = [
  ...BOOKING_POST_PAID_STATUSES,
  "REFUND_REQUESTED",
  "DISPUTED",
] as const;

export const BOOKING_DISPUTABLE_STATUSES = [
  ...BOOKING_POST_PAID_STATUSES,
  "REFUND_REQUESTED",
] as const;

export const INVOICE_PAYABLE_STATUSES = ["PENDING", "OVERDUE"] as const;

export interface BookingAmountSource {
  amount?: number | null;
  service_fee?: number | null;
  security_deposit?: number | null;
  room_type?: { price_per_month?: number | null } | null;
  property?: { price_per_month?: number | null } | null;
}

export interface InvoiceAmountSource {
  total_amount?: number | null;
  amount?: number | null;
  service_fee?: number | null;
}

export interface StateTransitionDecision {
  allowed: boolean;
  reason: string;
  isIdempotent?: boolean;
}

/**
 * Menghitung total tagihan Booking yang seharusnya dikirim ke Midtrans:
 * rentPrice + serviceFee + securityDeposit.
 * Prioritaskan snapshot `booking.amount` agar tidak berubah jika pemilik mengubah harga kamar setelah checkout.
 */
export function calculateExpectedBookingGrossAmount(
  booking: BookingAmountSource
): number {
  const snapshotAmount =
    typeof booking.amount === "number" && booking.amount > 0
      ? booking.amount
      : 0;
  const rentPrice =
    snapshotAmount ||
    booking.room_type?.price_per_month ||
    booking.property?.price_per_month ||
    0;
  const serviceFee =
    typeof booking.service_fee === "number" && booking.service_fee > 0
      ? booking.service_fee
      : SERVICE_FEE;
  const securityDeposit = Math.max(0, booking.security_deposit || 0);

  if (rentPrice <= 0) {
    return 0;
  }

  return Math.round(rentPrice + serviceFee + securityDeposit);
}

/**
 * Menghitung total tagihan Invoice bulanan yang seharusnya dikirim ke Midtrans.
 */
export function calculateExpectedInvoiceGrossAmount(
  invoice: InvoiceAmountSource
): number {
  if (typeof invoice.total_amount === "number" && invoice.total_amount > 0) {
    return Math.round(invoice.total_amount);
  }
  const rentAmount = Math.max(0, invoice.amount || 0);
  if (rentAmount <= 0) {
    return 0;
  }
  const serviceFee =
    typeof invoice.service_fee === "number"
      ? Math.max(0, invoice.service_fee)
      : SERVICE_FEE;
  return Math.round(rentAmount + serviceFee);
}

/**
 * Memvalidasi kecocokan gross_amount dari payload Midtrans (mis. "1505000.00" atau 1505000)
 * dengan nominal tagihan ekspektasi di database.
 */
export function isGrossAmountMatch(
  receivedGrossAmount: string | number | null | undefined,
  expectedAmount: number
): boolean {
  if (
    receivedGrossAmount === null ||
    receivedGrossAmount === undefined ||
    String(receivedGrossAmount).trim() === ""
  ) {
    return false;
  }
  const parsed = Number(receivedGrossAmount);
  if (
    !Number.isFinite(parsed) ||
    parsed <= 0 ||
    !Number.isFinite(expectedAmount) ||
    expectedAmount <= 0
  ) {
    return false;
  }
  return Math.abs(parsed - expectedAmount) <= 0.001;
}

/**
 * State-machine guard untuk transisi status Booking dari webhook Midtrans.
 * Mencegah status lanjutan (APPROVED, COMPLETED, DISPUTED, REFUNDED, dll.) tertimpa mundur ke PAID/CANCELLED.
 */
export function canBookingTransition(
  currentStatus: string,
  evaluatedStatus: EvaluatedMidtransStatus
): StateTransitionDecision {
  const status = (currentStatus || "").toUpperCase();

  if (evaluatedStatus === "PAID") {
    if (status === "PENDING") {
      return { allowed: true, reason: "Transition PENDING -> PAID allowed" };
    }
    return {
      allowed: false,
      isIdempotent: true,
      reason: `Booking already in status ${status}, transition to PAID blocked (Idempotent OK)`,
    };
  }

  if (evaluatedStatus === "CANCELLED") {
    if (status === "PENDING") {
      return {
        allowed: true,
        reason: "Transition PENDING -> CANCELLED allowed",
      };
    }
    if (status === "CANCELLED") {
      return {
        allowed: false,
        isIdempotent: true,
        reason: "Transaction already marked as CANCELLED (Idempotent OK)",
      };
    }
    return {
      allowed: false,
      isIdempotent: true,
      reason: `Booking already in status ${status}, transition to CANCELLED blocked (Idempotent OK)`,
    };
  }

  if (evaluatedStatus === "REFUNDED") {
    if (status === "REFUNDED") {
      return {
        allowed: false,
        isIdempotent: true,
        reason: "Booking already marked as REFUNDED (Idempotent OK)",
      };
    }
    if ((BOOKING_REFUNDABLE_STATUSES as readonly string[]).includes(status)) {
      return {
        allowed: true,
        reason: `Transition ${status} -> REFUNDED allowed`,
      };
    }
    return {
      allowed: false,
      isIdempotent: true,
      reason: `Cannot apply REFUNDED to booking in status ${status} (Idempotent OK)`,
    };
  }

  if (evaluatedStatus === "PARTIAL_REFUNDED") {
    if ((BOOKING_REFUNDABLE_STATUSES as readonly string[]).includes(status)) {
      return {
        allowed: true,
        reason: `Partial refund recorded on booking status ${status}`,
      };
    }
    return {
      allowed: false,
      isIdempotent: true,
      reason: `Cannot apply PARTIAL_REFUNDED to booking in status ${status} (Idempotent OK)`,
    };
  }

  if (evaluatedStatus === "DISPUTED") {
    if (status === "DISPUTED" || status === "REFUNDED") {
      return {
        allowed: false,
        isIdempotent: true,
        reason: `Booking already in terminal/dispute status ${status} (Idempotent OK)`,
      };
    }
    if ((BOOKING_DISPUTABLE_STATUSES as readonly string[]).includes(status)) {
      return {
        allowed: true,
        reason: `Transition ${status} -> DISPUTED allowed`,
      };
    }
    return {
      allowed: false,
      isIdempotent: true,
      reason: `Cannot apply DISPUTED to booking in status ${status} (Idempotent OK)`,
    };
  }

  return {
    allowed: false,
    isIdempotent: true,
    reason: `No state transition required for ${evaluatedStatus}`,
  };
}

/**
 * State-machine guard untuk transisi status Invoice bulanan dari webhook Midtrans.
 */
export function canInvoiceTransition(
  currentStatus: string,
  evaluatedStatus: EvaluatedMidtransStatus
): StateTransitionDecision {
  const status = (currentStatus || "").toUpperCase();

  if (evaluatedStatus === "PAID") {
    if ((INVOICE_PAYABLE_STATUSES as readonly string[]).includes(status)) {
      return { allowed: true, reason: `Transition ${status} -> PAID allowed` };
    }
    return {
      allowed: false,
      isIdempotent: true,
      reason: `Invoice already in status ${status}, transition to PAID blocked (Idempotent OK)`,
    };
  }

  if (evaluatedStatus === "CANCELLED") {
    if ((INVOICE_PAYABLE_STATUSES as readonly string[]).includes(status)) {
      return {
        allowed: true,
        reason: `Transition ${status} -> CANCELLED allowed`,
      };
    }
    return {
      allowed: false,
      isIdempotent: true,
      reason: `Invoice already in status ${status}, transition to CANCELLED blocked (Idempotent OK)`,
    };
  }

  if (evaluatedStatus === "REFUNDED") {
    if (status === "PAID") {
      return { allowed: true, reason: "Transition PAID -> REFUNDED allowed" };
    }
    return {
      allowed: false,
      isIdempotent: true,
      reason: `Invoice in status ${status} cannot transition to REFUNDED (Idempotent OK)`,
    };
  }

  if (evaluatedStatus === "PARTIAL_REFUNDED" || evaluatedStatus === "DISPUTED") {
    if (status === "PAID") {
      return {
        allowed: true,
        reason: `Audit ${evaluatedStatus} recorded on PAID invoice`,
      };
    }
    return {
      allowed: false,
      isIdempotent: true,
      reason: `Invoice in status ${status} ignored for ${evaluatedStatus} (Idempotent OK)`,
    };
  }

  return {
    allowed: false,
    isIdempotent: true,
    reason: `No invoice transition required for ${evaluatedStatus}`,
  };
}

export function appendAuditNote(
  existingNote: string | null | undefined,
  newEntry: string
): string {
  const cleanExisting = (existingNote || "").trim();
  const cleanNew = newEntry.trim();
  if (!cleanExisting) return cleanNew;
  if (cleanExisting.includes(cleanNew)) return cleanExisting;
  return `${cleanExisting} | ${cleanNew}`;
}

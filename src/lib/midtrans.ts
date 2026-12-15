import crypto from "crypto";

export const SERVICE_FEE = 5000;
export const INITIAL_COMMISSION_RATE = 0.05; // 5% komisi pemilik untuk booking bulan ke-1
export const RENEWAL_COMMISSION_RATE = 0; // 0% komisi pemilik untuk perpanjangan bulan ke-2+
/** @deprecated Gunakan INITIAL_COMMISSION_RATE atau RENEWAL_COMMISSION_RATE secara eksplisit */
export const DEFAULT_TAKE_RATE = INITIAL_COMMISSION_RATE;

export function isMidtransProduction(): boolean {
  return process.env.MIDTRANS_IS_PRODUCTION === "true";
}

export function getMidtransServerKey(): string {
  const key = process.env.MIDTRANS_SERVER_KEY?.trim();
  if (!key) {
    throw new Error("MIDTRANS_SERVER_KEY belum dikonfigurasi di environment variables (.env).");
  }
  return key;
}

/**
 * Memvalidasi kesesuaian kunci Midtrans dengan mode lingkungan (Sandbox vs Production)
 * agar tidak terjadi kesalahan transaksi lintas lingkungan.
 */
export function validateMidtransConfig(): {
  isProduction: boolean;
  warnings: string[];
} {
  const isProduction = isMidtransProduction();
  const serverKey = process.env.MIDTRANS_SERVER_KEY?.trim() || "";
  const clientKey = getMidtransClientKey().trim();
  const frontendIsProductionRaw = process.env.NEXT_PUBLIC_MIDTRANS_IS_PRODUCTION;
  const warnings: string[] = [];

  if (!serverKey) {
    throw new Error("MIDTRANS_SERVER_KEY belum dikonfigurasi di environment variables (.env).");
  }

  // 1. Cegah penggunaan Sandbox key saat mode Production aktif
  if (isProduction && serverKey.startsWith("SB-Mid-")) {
    throw new Error(
      "Konfigurasi Midtrans tidak valid: MIDTRANS_IS_PRODUCTION=true tetapi MIDTRANS_SERVER_KEY masih menggunakan kunci Sandbox (prefix SB-Mid-)."
    );
  }

  if (isProduction && clientKey.startsWith("SB-Mid-")) {
    throw new Error(
      "Konfigurasi Midtrans tidak valid: MIDTRANS_IS_PRODUCTION=true tetapi NEXT_PUBLIC_MIDTRANS_CLIENT_KEY masih menggunakan kunci Sandbox (prefix SB-Mid-)."
    );
  }

  // 2. Cegah penggunaan Production key saat mode Sandbox aktif
  if (!isProduction && serverKey.startsWith("Mid-server-")) {
    throw new Error(
      "Konfigurasi Midtrans tidak valid: MIDTRANS_IS_PRODUCTION=false (Sandbox) tetapi MIDTRANS_SERVER_KEY menggunakan kunci Production (Mid-server-)."
    );
  }

  if (!isProduction && clientKey.startsWith("Mid-client-")) {
    warnings.push(
      "MIDTRANS_IS_PRODUCTION=false tetapi NEXT_PUBLIC_MIDTRANS_CLIENT_KEY berawalan Mid-client- (pastikan bukan kunci Production)."
    );
  }

  // 3. Cegah ketidaksinkronan flag backend vs frontend jika keduanya diset
  if (
    typeof frontendIsProductionRaw === "string" &&
    frontendIsProductionRaw.trim() !== "" &&
    (frontendIsProductionRaw === "true") !== isProduction
  ) {
    throw new Error(
      "Konfigurasi Midtrans tidak sinkron: MIDTRANS_IS_PRODUCTION dan NEXT_PUBLIC_MIDTRANS_IS_PRODUCTION harus memiliki nilai yang sama."
    );
  }

  return { isProduction, warnings };
}

export function getMidtransClientKey(): string {
  return (
    process.env.NEXT_PUBLIC_MIDTRANS_CLIENT_KEY ||
    process.env.MIDTRANS_CLIENT_KEY ||
    ""
  );
}

export function getMidtransSnapUrl(): string {
  return isMidtransProduction()
    ? "https://app.midtrans.com/snap/v1/transactions"
    : "https://app.sandbox.midtrans.com/snap/v1/transactions";
}

export function getMidtransSnapScriptUrl(): string {
  return isMidtransProduction()
    ? "https://app.midtrans.com/snap/snap.js"
    : "https://app.sandbox.midtrans.com/snap/snap.js";
}

export function getMidtransCoreApiBaseUrl(): string {
  return isMidtransProduction()
    ? "https://api.midtrans.com/v2"
    : "https://api.sandbox.midtrans.com/v2";
}

export interface SnapItemDetail {
  id: string;
  name: string;
  price: number;
  quantity: number;
}

export interface SnapCustomerDetails {
  first_name: string;
  email?: string;
  phone?: string;
}

export interface CreateSnapTransactionParams {
  orderId: string;
  grossAmount: number;
  customerDetails: SnapCustomerDetails;
  itemDetails: SnapItemDetail[];
  expiryMinutes?: number;
}

export interface SnapTransactionResponse {
  token: string;
  redirect_url: string;
}

/**
 * Membuat transaksi Snap Midtrans dan mengembalikan token serta redirect_url
 */
export async function createSnapTransaction(
  params: CreateSnapTransactionParams
): Promise<SnapTransactionResponse> {
  validateMidtransConfig();
  const serverKey = getMidtransServerKey();
  const snapUrl = getMidtransSnapUrl();

  const authHeader = `Basic ${Buffer.from(`${serverKey}:`).toString("base64")}`;

  const payload: Record<string, unknown> = {
    transaction_details: {
      order_id: params.orderId,
      gross_amount: Math.round(params.grossAmount),
    },
    customer_details: {
      first_name: params.customerDetails.first_name,
      email: params.customerDetails.email || undefined,
      phone: params.customerDetails.phone || undefined,
    },
    item_details: params.itemDetails.map((item) => ({
      id: item.id.substring(0, 50),
      name: item.name.substring(0, 50),
      price: Math.round(item.price),
      quantity: item.quantity,
    })),
    // Kanal pembayaran ramah mahasiswa: QRIS & VA Bank Nasional
    enabled_payments: [
      "gopay",
      "shopeepay",
      "qris",
      "bca_va",
      "bni_va",
      "bri_va",
      "mandiri_bill",
      "permata_va",
      "other_va",
    ],
  };

  if (params.expiryMinutes && params.expiryMinutes > 0) {
    payload.expiry = {
      unit: "minutes",
      duration: params.expiryMinutes,
    };
  }

  const response = await fetch(snapUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: authHeader,
    },
    body: JSON.stringify(payload),
  });

  const responseBody = await response.json();

  if (!response.ok) {
    const errorMsg =
      Array.isArray(responseBody?.error_messages)
        ? responseBody.error_messages.join(", ")
        : responseBody?.message || "Gagal membuat transaksi Snap Midtrans";
    throw new Error(`Midtrans API Error (${response.status}): ${errorMsg}`);
  }

  return {
    token: responseBody.token,
    redirect_url: responseBody.redirect_url,
  };
}

export interface MidtransTransactionStatusResult {
  found: boolean;
  statusCode: string;
  orderId: string;
  transactionId: string | null;
  transactionStatus: string | null;
  fraudStatus?: string;
  paymentType: string | null;
  grossAmount: string | number | null;
  settlementTime: string | null;
  statusMessage: string;
  raw: Record<string, unknown>;
}

/**
 * Memeriksa status transaksi aktual ke Midtrans Core API:
 * GET /v2/{order_id}/status dengan Basic Auth MIDTRANS_SERVER_KEY.
 * Catatan: Jika transaksi belum dibuat/belum dipilih di Midtrans (status_code 404),
 * kembalikan { found: false } tanpa melempar error.
 */
export async function getMidtransTransactionStatus(
  orderId: string
): Promise<MidtransTransactionStatusResult> {
  const cleanOrderId = orderId?.trim();
  if (!cleanOrderId) {
    throw new Error("Order ID Midtrans tidak boleh kosong.");
  }

  validateMidtransConfig();
  const serverKey = getMidtransServerKey();
  const statusUrl = `${getMidtransCoreApiBaseUrl()}/${encodeURIComponent(cleanOrderId)}/status`;
  const authHeader = `Basic ${Buffer.from(`${serverKey}:`).toString("base64")}`;

  let response: Response;
  try {
    response = await fetch(statusUrl, {
      method: "GET",
      headers: {
        Accept: "application/json",
        Authorization: authHeader,
      },
      cache: "no-store",
      signal: AbortSignal.timeout(10000),
    });
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : "Network error";
    throw new Error(`Midtrans Status API Error (network): ${errMsg}`);
  }

  const responseBody = (await response.json().catch(() => ({}))) as Record<
    string,
    unknown
  >;
  const bodyStatusCode = String(
    responseBody?.status_code ?? response.status ?? ""
  );

  // Transaksi belum dibuat / user belum memilih metode bayar di Snap bukan merupakan error
  if (response.status === 404 || bodyStatusCode === "404") {
    return {
      found: false,
      statusCode: "404",
      orderId: cleanOrderId,
      transactionId: null,
      transactionStatus: null,
      fraudStatus: undefined,
      paymentType: null,
      grossAmount: null,
      settlementTime: null,
      statusMessage:
        typeof responseBody?.status_message === "string"
          ? responseBody.status_message
          : "Transaction doesn't exist.",
      raw: responseBody,
    };
  }

  if (!response.ok) {
    const errorMsg =
      typeof responseBody?.status_message === "string"
        ? responseBody.status_message
        : "Gagal mengambil status transaksi dari Midtrans";
    throw new Error(
      `Midtrans Status API Error (${response.status}): ${errorMsg}`
    );
  }

  return {
    found: true,
    statusCode: bodyStatusCode || "200",
    orderId:
      typeof responseBody.order_id === "string"
        ? responseBody.order_id
        : cleanOrderId,
    transactionId:
      typeof responseBody.transaction_id === "string" &&
      responseBody.transaction_id.trim()
        ? responseBody.transaction_id.trim()
        : null,
    transactionStatus:
      typeof responseBody.transaction_status === "string" &&
      responseBody.transaction_status.trim()
        ? responseBody.transaction_status.trim().toLowerCase()
        : null,
    fraudStatus:
      typeof responseBody.fraud_status === "string" &&
      responseBody.fraud_status.trim()
        ? responseBody.fraud_status.trim().toLowerCase()
        : undefined,
    paymentType:
      typeof responseBody.payment_type === "string" &&
      responseBody.payment_type.trim()
        ? responseBody.payment_type.trim()
        : null,
    grossAmount:
      typeof responseBody.gross_amount === "string" ||
      typeof responseBody.gross_amount === "number"
        ? responseBody.gross_amount
        : null,
    settlementTime:
      typeof responseBody.settlement_time === "string" &&
      responseBody.settlement_time.trim()
        ? responseBody.settlement_time.trim()
        : null,
    statusMessage:
      typeof responseBody.status_message === "string"
        ? responseBody.status_message
        : "Success",
    raw: responseBody,
  };
}

/**
 * Validasi Signature Key SHA-512 dari Webhook HTTP Notification Midtrans
 * Rumus: SHA512(order_id + status_code + gross_amount + ServerKey)
 */
export function verifyMidtransSignature(
  orderId: string,
  statusCode: string,
  grossAmount: string | number,
  signatureKey: string
): boolean {
  try {
    if (typeof signatureKey !== "string" || !signatureKey.trim()) {
      return false;
    }

    const normalizedSignature = signatureKey.trim().toLowerCase();
    const receivedBuf = Buffer.from(normalizedSignature, "utf-8");

    const safeCompareHex = (expectedHex: string): boolean => {
      const expectedBuf = Buffer.from(expectedHex.toLowerCase(), "utf-8");
      if (expectedBuf.length !== receivedBuf.length) {
        return false;
      }
      return crypto.timingSafeEqual(expectedBuf, receivedBuf);
    };

    const serverKey = getMidtransServerKey();
    const keysToTry = [serverKey];

    // Tambahkan Signature Key sekunder jika dikonfigurasi di dashboard
    if (
      process.env.MIDTRANS_SIGNATURE_KEY &&
      !keysToTry.includes(process.env.MIDTRANS_SIGNATURE_KEY)
    ) {
      keysToTry.push(process.env.MIDTRANS_SIGNATURE_KEY);
    }

    for (const key of keysToTry) {
      // 1. Coba hash pertama dengan nilai gross_amount apa adanya
      const rawString = `${orderId}${statusCode}${grossAmount}${key}`;
      const calculatedSignature = crypto
        .createHash("sha512")
        .update(rawString)
        .digest("hex");

      if (safeCompareHex(calculatedSignature)) {
        return true;
      }

      // 2. Coba alternatif format desimal (.00 atau integer)
      const strAmount = String(grossAmount);
      const altAmount = strAmount.includes(".")
        ? strAmount.split(".")[0]
        : `${strAmount}.00`;
      const altRawString = `${orderId}${statusCode}${altAmount}${key}`;
      const altSignature = crypto
        .createHash("sha512")
        .update(altRawString)
        .digest("hex");

      if (safeCompareHex(altSignature)) {
        return true;
      }
    }

    return false;
  } catch (error) {
    console.error("Kesalahan saat validasi signature Midtrans:", error);
    return false;
  }
}

export interface BookingFinancialsParams {
  rentPrice: number;
  isRenewal?: boolean;
  securityDeposit?: number;
  serviceFee?: number;
  customCommissionRate?: number;
}

export interface BookingFinancialsResult {
  rentPrice: number;
  serviceFee: number;
  securityDeposit: number;
  totalTenantAmount: number;
  commissionRate: number;
  commissionAmount: number;
  netOwnerAmount: number;
}

/**
 * Kalkulator monetisasi terpusat (server-side) untuk transaksi sewa KosPasti:
 * - Booking bulan ke-1: komisi pemilik 5% (`INITIAL_COMMISSION_RATE`), biaya layanan penyewa Rp5.000
 * - Perpanjangan bulan ke-2+: komisi pemilik 0% (`RENEWAL_COMMISSION_RATE`), biaya layanan penyewa Rp5.000
 * - Deposit jaminan ditambahkan ke total bayar penyewa tanpa dipotong komisi.
 */
export function calculateBookingFinancials({
  rentPrice,
  isRenewal = false,
  securityDeposit = 0,
  serviceFee = SERVICE_FEE,
  customCommissionRate,
}: BookingFinancialsParams): BookingFinancialsResult {
  const safeRent = Math.max(0, Math.round(rentPrice));
  const safeServiceFee = Math.max(0, Math.round(serviceFee));
  const safeDeposit = Math.max(0, Math.round(securityDeposit));

  const commissionRate =
    typeof customCommissionRate === "number"
      ? Math.max(0, customCommissionRate)
      : isRenewal
      ? RENEWAL_COMMISSION_RATE
      : INITIAL_COMMISSION_RATE;

  const commissionAmount = Math.round(safeRent * commissionRate);
  const netOwnerAmount = Math.max(0, safeRent - commissionAmount);
  const totalTenantAmount = safeRent + safeServiceFee + safeDeposit;

  return {
    rentPrice: safeRent,
    serviceFee: safeServiceFee,
    securityDeposit: safeDeposit,
    totalTenantAmount,
    commissionRate,
    commissionAmount,
    netOwnerAmount,
  };
}

/**
 * Menghitung komisi platform (Take Rate) saat pencairan sewa ke pemilik kos
 */
export function calculatePlatformCommission(
  rentAmount: number,
  rate: number = INITIAL_COMMISSION_RATE
): {
  grossAmount: number;
  platformFee: number;
  netAmount: number;
} {
  const safeRent = Math.max(0, rentAmount);
  const platformFee = Math.round(safeRent * rate);
  const netAmount = Math.max(0, safeRent - platformFee);

  return {
    grossAmount: safeRent,
    platformFee,
    netAmount,
  };
}

export type EvaluatedMidtransStatus =
  | "PAID"
  | "PENDING"
  | "CANCELLED"
  | "REFUNDED"
  | "PARTIAL_REFUNDED"
  | "DISPUTED"
  | "UNKNOWN";

/**
 * Evaluasi status notifikasi Midtrans ke status pesanan KosPasti
 */
export function evaluateMidtransStatus(
  transactionStatus: string,
  fraudStatus?: string
): EvaluatedMidtransStatus {
  const status = transactionStatus?.toLowerCase();
  const fraud = fraudStatus?.toLowerCase();

  if (status === "capture") {
    if (fraud === "challenge") {
      return "PENDING";
    }
    if (fraud === "accept") {
      return "PAID";
    }
    if (fraud === "deny") {
      return "CANCELLED";
    }
  }

  if (status === "settlement") {
    return "PAID";
  }

  if (status === "pending") {
    return "PENDING";
  }

  if (
    status === "deny" ||
    status === "cancel" ||
    status === "expire" ||
    status === "failure"
  ) {
    return "CANCELLED";
  }

  if (status === "refund") {
    return "REFUNDED";
  }

  if (status === "partial_refund") {
    return "PARTIAL_REFUNDED";
  }

  if (status === "chargeback" || status === "partial_chargeback") {
    return "DISPUTED";
  }

  return "UNKNOWN";
}

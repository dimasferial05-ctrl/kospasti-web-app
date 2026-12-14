export const PAID_CHECKOUT_STATUSES = [
  "PAID",
  "APPROVED",
  "ACCEPTED",
  "COMPLETED",
  "PAYOUT_PENDING",
  "PAYOUT_PAID",
] as const;

export const TERMINAL_FAILED_CHECKOUT_STATUSES = [
  "CANCELLED",
  "REJECTED",
  "REFUNDED",
] as const;

export function isBookingPaidStatus(status?: string | null): boolean {
  if (!status) return false;
  return (PAID_CHECKOUT_STATUSES as readonly string[]).includes(status.toUpperCase());
}

export function isBookingCancelledStatus(status?: string | null): boolean {
  if (!status) return false;
  return (TERMINAL_FAILED_CHECKOUT_STATUSES as readonly string[]).includes(status.toUpperCase());
}

export type SnapCallbackEvent = "SUCCESS" | "PENDING" | "CLOSED";

export function getSnapNoticeMessage(event: SnapCallbackEvent): {
  title: string;
  description: string;
} {
  if (event === "SUCCESS") {
    return {
      title: "Menyinkronkan Pembayaran",
      description:
        "Pembayaran Anda diterima oleh Midtrans. Sistem sedang menyinkronkan status pesanan secara otomatis. Mohon tunggu sebentar...",
    };
  }
  if (event === "CLOSED") {
    return {
      title: "Popup Pembayaran Ditutup",
      description:
        "Anda menutup jendela Midtrans sebelum proses selesai. Jika Anda sudah menyelesaikan transfer, sistem sedang memeriksa status otomatis. Jika belum, klik tombol Bayar untuk melanjutkan atau klik 'Periksa Status Pembayaran'.",
    };
  }
  return {
    title: "Menunggu Pembayaran",
    description:
      "Tagihan pembayaran sedang aktif di Midtrans. Selesaikan pembayaran Anda di e-Wallet / m-Banking, lalu sistem akan memperbarui status secara otomatis atau klik 'Periksa Status Pembayaran'.",
  };
}

"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import { useParams, useRouter } from "next/navigation";
import Script from "next/script";
import { CustomerSupportWidget } from "@/components/support/CustomerSupportWidget";
import {
  Loader2,
  ArrowLeft,
  ShieldCheck,
  Building2,
  Calendar,
  BedDouble,
  AlertCircle,
  X,
  CreditCard,
  Wallet,
  Clock,
  CheckCircle2,
  RefreshCw,
  Lock,
} from "lucide-react";
import {
  isBookingPaidStatus,
  isBookingCancelledStatus,
  getSnapNoticeMessage,
  createStatusPoller,
  type SnapCallbackEvent,
} from "@/lib/checkout-status";

declare global {
  interface Window {
    snap?: {
      pay: (
        token: string,
        options?: {
          onSuccess?: (result: unknown) => void;
          onPending?: (result: unknown) => void;
          onError?: (result: unknown) => void;
          onClose?: () => void;
        }
      ) => void;
    };
  }
}

interface BookingDetail {
  id: string;
  isRenewal?: boolean;
  studentName: string;
  studentWhatsapp: string;
  moveInDate: string;
  status: string;
  createdAt: string;
  property: {
    id: string;
    name: string;
    address: string | null;
    price_per_month: number;
    image_url: string | null;
    gender_type: string;
  } | null;
  roomType: {
    id: string;
    name: string;
    price_per_month: number;
    image_url: string | null;
  } | null;
  pricing: {
    rentPrice: number;
    adminFee: number;
    securityDeposit?: number;
    totalPrice: number;
  };
}

function formatRupiah(amount: number) {
  return new Intl.NumberFormat("id-ID", {
    style: "currency",
    currency: "IDR",
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  }).format(amount);
}

function formatDate(dateStr: string) {
  try {
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return dateStr;
    return new Intl.DateTimeFormat("id-ID", {
      day: "numeric",
      month: "long",
      year: "numeric",
    }).format(d);
  } catch {
    return dateStr;
  }
}

export default function CheckoutPage() {
  const router = useRouter();
  const params = useParams();
  const bookingId = params?.bookingId as string;

  const [booking, setBooking] = useState<BookingDetail | null>(null);
  const [isLoading, setIsLoading] = useState(Boolean(bookingId));
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [isProcessing, setIsProcessing] = useState(false);
  const [paymentError, setPaymentError] = useState<string | null>(null);
  const [isAgreedToTerms, setIsAgreedToTerms] = useState<boolean>(false);
  const [pendingTitle, setPendingTitle] = useState<string>("Menunggu Pembayaran");
  const [pendingNotice, setPendingNotice] = useState<string | null>(null);
  const [isCheckingStatus, setIsCheckingStatus] = useState<boolean>(false);
  const [isPolling, setIsPolling] = useState<boolean>(false);

  const pollerRef = useRef<{ stop: () => void } | null>(null);
  const isMountedRef = useRef<boolean>(true);

  const stopPolling = useCallback(() => {
    if (pollerRef.current) {
      pollerRef.current.stop();
      pollerRef.current = null;
    }
    if (isMountedRef.current) {
      setIsPolling(false);
    }
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (pollerRef.current) {
        pollerRef.current.stop();
        pollerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!bookingId) {
      return;
    }

    let isMounted = true;

    async function loadBooking() {
      setIsLoading(true);
      setFetchError(null);
      try {
        const res = await fetch(`/api/bookings/${bookingId}`, { cache: "no-store" });
        const result = await res.json();
        if (res.ok && result.data) {
          if (isBookingPaidStatus(result.data.status)) {
            router.replace(`/receipt/${bookingId}`);
            return;
          }
          if (isMounted) {
            setBooking(result.data);
          }
        }
      } catch (err: unknown) {
        if (isMounted) {
          console.error("Fetch booking detail error:", err);
          setFetchError(
            err instanceof Error
              ? err.message
              : "Terjadi kesalahan saat memuat rincian pesanan"
          );
        }
      } finally {
        if (isMounted) {
          setIsLoading(false);
        }
      }
    }

    loadBooking();

    return () => {
      isMounted = false;
    };
  }, [bookingId, router]);

  const syncBookingStatus = useCallback(
    async ({
      silent = false,
      activeSync = false,
      isCancelled,
    }: {
      silent?: boolean;
      activeSync?: boolean;
      isCancelled?: () => boolean;
    } = {}): Promise<"PAID" | "CANCELLED" | "PENDING"> => {
      if (!bookingId) return "PENDING";
      try {
        const endpoint = activeSync
          ? `/api/bookings/${bookingId}/sync-status`
          : `/api/bookings/${bookingId}`;
        const res = await fetch(endpoint, { cache: "no-store" });
        const data = await res.json().catch(() => null);
        if (!isMountedRef.current || isCancelled?.()) {
          return "PENDING";
        }

        if (!res.ok || !data?.data) {
          if (!silent) {
            setPendingTitle("Menunggu Konfirmasi Gateway");
            setPendingNotice(
              data?.error ||
                "Belum dapat menghubungi gateway pembayaran saat ini. Silakan coba klik 'Periksa Status Pembayaran' beberapa saat lagi."
            );
          }
          return "PENDING";
        }

        const latestStatus = String(data.data.status || "");

        if (isBookingPaidStatus(latestStatus)) {
          stopPolling();
          if (!activeSync) {
            setBooking(data.data as BookingDetail);
          } else {
            setBooking((prev) => (prev ? { ...prev, status: latestStatus } : prev));
          }
          setPendingNotice(null);
          setPaymentError(null);
          router.replace(`/receipt/${bookingId}`);
          return "PAID";
        }

        if (isBookingCancelledStatus(latestStatus)) {
          stopPolling();
          if (!activeSync) {
            setBooking(data.data as BookingDetail);
          } else {
            setBooking((prev) => (prev ? { ...prev, status: latestStatus } : prev));
          }
          setPendingNotice(null);
          setPaymentError(
            "Pesanan ini telah dibatalkan atau kedaluwarsa. Silakan buat pesanan baru jika masih membutuhkan kamar."
          );
          return "CANCELLED";
        }

        if (!silent) {
          setPendingTitle("Menunggu Konfirmasi Gateway");
          setPendingNotice(
            (activeSync && typeof data?.message === "string" && data.message) ||
              "Pembayaran belum terverifikasi dari gateway. Jika Anda telah selesai bayar di QRIS / Bank, mohon tunggu beberapa saat untuk pembaruan webhook atau klik 'Periksa Status Pembayaran'."
          );
        }
        return "PENDING";
      } catch (err) {
        console.error("Gagal memeriksa status booking:", err);
        if (!silent && isMountedRef.current) {
          setPendingTitle("Gagal Memeriksa Status");
          setPendingNotice(
            "Koneksi ke server terganggu saat memeriksa status pembayaran. Silakan periksa jaringan Anda lalu klik 'Periksa Status Pembayaran' kembali."
          );
        }
        return "PENDING";
      }
    },
    [bookingId, router, stopPolling]
  );

  const startStatusPolling = useCallback(
    (event: SnapCallbackEvent) => {
      stopPolling();
      const notice = getSnapNoticeMessage(event);
      setPendingTitle(notice.title);
      setPendingNotice(notice.description);
      setPaymentError(null);
      setIsPolling(true);

      const poller = createStatusPoller({
        intervalMs: 3000,
        maxAttempts: 10,
        checkStatus: (isCancelled) =>
          syncBookingStatus({ silent: true, isCancelled }),
        onStop: () => {
          if (isMountedRef.current) {
            setIsPolling(false);
          }
        },
      });
      pollerRef.current = poller;
      poller.start();
    },
    [stopPolling, syncBookingStatus]
  );

  const handleCheckStatus = async () => {
    setIsCheckingStatus(true);
    setPaymentError(null);
    try {
      await syncBookingStatus({ silent: false, activeSync: true });
    } finally {
      if (isMountedRef.current) {
        setIsCheckingStatus(false);
      }
    }
  };

  const handlePay = async () => {
    if (!isAgreedToTerms) return;
    stopPolling();
    setPaymentError(null);
    setPendingNotice(null);
    setIsProcessing(true);

    try {
      // Cek apakah snap popup tersedia di browser
      const res = await fetch(`/api/bookings/${bookingId}/snap-token`, {
        method: "POST",
      });

      const data = await res.json().catch(() => null);

      if (!res.ok || !data?.token) {
        throw new Error(
          data?.error ||
            "Gagal mendapatkan sesi pembayaran Midtrans. Pastikan gateway aktif dan silakan coba lagi."
        );
      }

      if (typeof window === "undefined" || !window.snap?.pay) {
        throw new Error(
          "Modul Midtrans Snap sedang dimuat ke peramban. Mohon tunggu beberapa detik lalu klik tombol lagi."
        );
      }

      window.snap.pay(data.token, {
        onSuccess: () => {
          setIsProcessing(false);
          startStatusPolling("SUCCESS");
        },
        onPending: () => {
          // Pengguna baru saja memilih metode bayar di Snap tapi belum transfer
          setIsProcessing(false);
          startStatusPolling("PENDING");
        },
        onError: (err) => {
          console.error("Midtrans Snap error:", err);
          stopPolling();
          setPaymentError("Pembayaran dibatalkan atau gagal diproses oleh gateway.");
          setIsProcessing(false);
        },
        onClose: () => {
          // Menutup popup BUKAN berarti gagal — tampilkan panduan & cek status otomatis
          setIsProcessing(false);
          startStatusPolling("CLOSED");
        },
      });
    } catch (error: unknown) {
      console.error(error);
      const errorMessage =
        error instanceof Error
          ? error.message
          : "Terjadi kesalahan saat memproses pembayaran. Silakan coba lagi.";
      setPaymentError(errorMessage);
      setIsProcessing(false);
    }
  };

  const rentPrice = booking?.pricing?.rentPrice ?? 0;
  const adminFee = booking?.pricing?.adminFee ?? 5000;
  const securityDeposit = booking?.pricing?.securityDeposit ?? 0;
  const totalPrice = booking?.pricing?.totalPrice ?? rentPrice + adminFee + securityDeposit;
  const isCancelledBooking = isBookingCancelledStatus(booking?.status);

  if (booking && isBookingPaidStatus(booking.status)) {
    return (
      <div className="min-h-screen bg-slate-50 dark:bg-slate-950 flex items-center justify-center p-4">
        <div className="bg-white dark:bg-slate-900 rounded-2xl shadow-xl p-8 text-center max-w-md w-full border border-slate-100 dark:border-slate-800 animate-in fade-in zoom-in-95 duration-200">
          <div className="w-16 h-16 bg-emerald-100 dark:bg-emerald-950/60 text-emerald-600 dark:text-emerald-400 rounded-full flex items-center justify-center mx-auto mb-4">
            <CheckCircle2 className="w-9 h-9" />
          </div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-white">Pesanan Sudah Lunas</h1>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-2 leading-relaxed">
            Pembayaran untuk pesanan ini telah terverifikasi dan berstatus lunas. Anda tidak perlu melakukan pembayaran lagi.
          </p>
          <div className="mt-6 flex flex-col gap-2.5">
            <button
              type="button"
              onClick={() => router.push(`/receipt/${bookingId}`)}
              className="w-full py-2.5 px-4 bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs sm:text-sm rounded-xl transition-colors cursor-pointer"
            >
              Buka Kuitansi Resmi &amp; Voucher
            </button>
            <button
              type="button"
              onClick={() => router.push("/profil?tab=bookings")}
              className="w-full py-2.5 px-4 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 font-semibold text-xs sm:text-sm rounded-xl transition-colors cursor-pointer"
            >
              Ke Riwayat Pesanan
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 flex flex-col justify-center items-center p-4 sm:p-6 lg:p-12 transition-colors duration-200">
      <div className="w-full max-w-5xl mx-auto">
        {/* Tombol Kembali / Header Brand */}
        <div className="mb-6 flex items-center justify-between">
          <button
            type="button"
            onClick={() => {
              if (typeof window !== "undefined" && window.history.length > 1) {
                router.back();
              } else {
                router.push("/profil?tab=bookings");
              }
            }}
            className="inline-flex items-center text-sm font-medium text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200 transition-colors cursor-pointer"
          >
            <ArrowLeft className="w-4 h-4 mr-1.5" />
            Kembali
          </button>
          <div className="flex items-center gap-1 text-xs font-medium text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200/60 dark:border-emerald-800/60 px-2.5 py-1 rounded-full">
            <ShieldCheck className="w-3.5 h-3.5" />
            <span>Pembayaran Aman</span>
          </div>
        </div>

        {/* Wrapper Dua Kolom (Grid) */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 lg:gap-12 items-start">
          {/* KOLOM KIRI: Ringkasan Pesanan & Panduan */}
          <div className="flex flex-col gap-4">
            <div>
              <h2 className="text-xl font-bold text-slate-900 dark:text-white">Ringkasan Pesanan</h2>
              <p className="text-sm text-slate-500 dark:text-slate-400">
                Periksa kembali detail pesanan Anda sebelum melakukan pembayaran.
              </p>
            </div>

            {fetchError && (
              <div className="p-4 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 rounded-xl text-amber-800 dark:text-amber-200 text-sm flex items-start gap-2.5">
                <AlertCircle className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                <div>
                  <p className="font-semibold">Informasi Pesanan</p>
                  <p className="text-xs text-amber-700 dark:text-amber-300 mt-0.5">{fetchError}</p>
                </div>
              </div>
            )}

            <div className="bg-white dark:bg-slate-900 p-5 rounded-xl border border-slate-200 dark:border-slate-800 shadow-sm flex flex-col gap-3.5">
              {/* ID Booking & Status */}
              <div className="border-b border-slate-100 dark:border-slate-800 pb-3 flex items-center justify-between">
                <div>
                  <p className="text-xs text-slate-500 dark:text-slate-400">ID Booking</p>
                  <p className="font-mono text-sm font-semibold text-slate-800 dark:text-slate-100">
                    {bookingId || "BKG-12345"}
                  </p>
                </div>
                {booking?.status && (
                  <span
                    className={`text-[11px] font-semibold px-2.5 py-0.5 rounded-full ${
                      booking.status === "PAID"
                        ? "bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800/60"
                        : "bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-800/60"
                    }`}
                  >
                    {booking.status}
                  </span>
                )}
              </div>

              {/* Detail Properti & Kamar */}
              {isLoading ? (
                <div className="py-4 flex items-center justify-center gap-2 text-slate-400 dark:text-slate-500 text-xs">
                  <Loader2 className="w-4 h-4 animate-spin text-emerald-600 dark:text-emerald-400" />
                  <span>Memuat detail pesanan...</span>
                </div>
              ) : booking ? (
                <div className="border-b border-slate-100 dark:border-slate-800 pb-3 space-y-2 text-xs text-slate-600 dark:text-slate-300">
                  <div className="flex items-center gap-2 text-slate-800 dark:text-slate-100 font-semibold text-sm">
                    <Building2 className="w-4 h-4 text-slate-500 dark:text-slate-400 shrink-0" />
                    <span>{booking.property?.name || "Kos"}</span>
                  </div>
                  {booking.roomType && (
                    <div className="flex items-center gap-2 pl-0.5 text-slate-600 dark:text-slate-300">
                      <BedDouble className="w-3.5 h-3.5 text-slate-400 dark:text-slate-500 shrink-0" />
                      <span>Tipe: {booking.roomType.name}</span>
                    </div>
                  )}
                  {booking.moveInDate && (
                    <div className="flex items-center gap-2 pl-0.5 text-slate-500 dark:text-slate-400">
                      <Calendar className="w-3.5 h-3.5 text-slate-400 dark:text-slate-500 shrink-0" />
                      <span>Mulai Masuk: {formatDate(booking.moveInDate)}</span>
                    </div>
                  )}
                </div>
              ) : null}

              {/* Tipe Pembayaran */}
              <div className="border-b border-slate-100 dark:border-slate-800 pb-3">
                <p className="text-xs text-slate-500 dark:text-slate-400">Tipe Pembayaran</p>
                <p className="text-sm font-semibold text-slate-800 dark:text-slate-100">
                  {booking?.isRenewal ? "Perpanjangan Sewa (Escrow)" : "Booking Fee (Escrow)"}
                </p>
              </div>

              {/* Rincian Harga / Breakdown */}
              <div className="space-y-2 pt-1 border-b border-slate-100 dark:border-slate-800 pb-3.5 text-xs text-slate-600 dark:text-slate-300">
                <div className="flex items-center justify-between">
                  <span>Biaya Sewa Kos (1 Bulan)</span>
                  <span className="font-medium text-slate-800 dark:text-slate-100">
                    {isLoading
                      ? "..."
                      : booking
                      ? formatRupiah(rentPrice)
                      : "-"}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="flex items-center gap-1">
                    Biaya Layanan / Admin
                    <span className="text-[10px] text-slate-400 dark:text-slate-500 bg-slate-100 dark:bg-slate-800 px-1 py-0.2 rounded">
                      Flat
                    </span>
                  </span>
                  <span className="font-medium text-slate-800 dark:text-slate-100">
                    {formatRupiah(adminFee)}
                  </span>
                </div>
                {securityDeposit > 0 && (
                  <div className="flex items-center justify-between">
                    <span className="flex items-center gap-1">
                      <span>Deposit Jaminan Kerusakan</span>
                      <span className="text-[10px] text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/60 border border-emerald-200 dark:border-emerald-800 px-1 py-0.2 rounded font-medium">
                        Dapat Dikembalikan
                      </span>
                    </span>
                    <span className="font-medium text-slate-800 dark:text-slate-100">
                      {formatRupiah(securityDeposit)}
                    </span>
                  </div>
                )}
              </div>

              {securityDeposit > 0 && (
                <div className="p-3 bg-emerald-50/70 dark:bg-emerald-950/30 border border-emerald-100 dark:border-emerald-900/40 rounded-xl flex items-start gap-2.5 text-left">
                  <ShieldCheck className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                  <p className="text-[11px] text-slate-600 dark:text-slate-400 leading-relaxed">
                    Uang deposit jaminan <strong>{formatRupiah(securityDeposit)}</strong> ditahan aman di Rekening Bersama (Escrow) KosPasti dan akan dikembalikan 100% ke rekening Anda saat checkout kamar jika fasilitas diserahkan dalam kondisi baik.
                  </p>
                </div>
              )}

              {/* Garansi Escrow 12 Jam KosPasti */}
              <div className="p-3.5 bg-emerald-50/80 dark:bg-emerald-950/30 border border-emerald-200/70 dark:border-emerald-800/50 rounded-xl flex items-start gap-2.5 text-left">
                <ShieldCheck className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                <div className="space-y-0.5">
                  <p className="text-xs font-bold text-emerald-800 dark:text-emerald-300">
                    Garansi Escrow 12 Jam KosPasti
                  </p>
                  <p className="text-[11px] text-slate-600 dark:text-slate-400 leading-relaxed">
                    Dana sewa ditahan aman di Rekening Bersama KosPasti dan baru diteruskan ke pemilik kos{" "}
                    <strong>12 jam setelah Anda check-in</strong> tanpa kendala atau sanggahan.
                  </p>
                </div>
              </div>

              {/* Total Tagihan */}
              <div className="flex items-center justify-between pt-1">
                <div>
                  <p className="text-xs text-slate-500 dark:text-slate-400">Total Tagihan</p>
                  <p className="text-xs text-slate-400 dark:text-slate-500">Sudah termasuk biaya admin</p>
                </div>
                <p className="text-xl font-bold text-emerald-700 dark:text-emerald-400 tracking-tight">
                  {isLoading
                    ? "..."
                    : booking
                    ? formatRupiah(totalPrice)
                    : formatRupiah(totalPrice)}
                </p>
              </div>
            </div>

            {/* Panduan Pembayaran */}
            <div className="bg-slate-50/80 dark:bg-slate-900/60 rounded-xl p-4 text-left border border-slate-100 dark:border-slate-800">
              <h2 className="text-xs font-semibold text-slate-700 dark:text-slate-300 uppercase tracking-wider mb-2">
                Panduan Pembayaran:
              </h2>
              <ol className="text-xs text-slate-600 dark:text-slate-300 space-y-1.5 list-decimal list-inside">
                <li>Centang persetujuan Syarat &amp; Ketentuan pada panel pembayaran.</li>
                <li>Klik tombol <strong>Bayar Sekarang</strong> untuk membuka popup resmi <strong>Midtrans Snap</strong>.</li>
                <li>Pilih metode pembayaran favorit Anda (QRIS, GoPay, ShopeePay, atau Virtual Account Bank).</li>
                <li>Selesaikan pembayaran; status pesanan akan tersinkronisasi otomatis dalam beberapa detik.</li>
              </ol>
            </div>
          </div>

          {/* KOLOM KANAN: Kartu Pembayaran Resmi Midtrans Snap */}
          <div className="w-full max-w-md mx-auto lg:max-w-none">
            <div className="bg-white dark:bg-slate-900 rounded-2xl shadow-soft border border-slate-200/80 dark:border-slate-800 overflow-hidden text-center p-6 sm:p-8">
              {/* Header Card & Badge Midtrans Snap */}
              <div className="space-y-2">
                <div className="inline-flex items-center justify-center gap-1.5 bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 font-bold tracking-wide text-[11px] px-3 py-1 rounded-full border border-emerald-200/80 dark:border-emerald-800">
                  <Lock className="w-3 h-3" />
                  <span>Midtrans Snap • Terenkripsi</span>
                </div>
                <h1 className="text-xl sm:text-2xl font-extrabold tracking-tight text-slate-900 dark:text-white">
                  {booking?.isRenewal ? "Pembayaran Perpanjangan Sewa" : "Pembayaran DP Kos"}
                </h1>
                <p className="text-sm text-slate-500 dark:text-slate-400 max-w-xs mx-auto">
                  {booking?.isRenewal
                    ? "Lanjutkan masa tinggal di kos ini dengan pembayaran aman melalui jendela resmi Midtrans Snap."
                    : "Gunakan aplikasi e-Wallet atau M-Banking Anda melalui jendela resmi Midtrans Snap."}
                </p>
              </div>

              {/* Official Snap Summary Box (Tanpa QRIS Statis Tiruan) */}
              <div className="my-6 p-5 bg-slate-50 dark:bg-slate-800/40 border border-slate-200/80 dark:border-slate-700 rounded-2xl flex flex-col items-center justify-center space-y-2.5">
                <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  Total Pembayaran
                </span>
                <p className="text-3xl font-black text-emerald-700 dark:text-emerald-400 tracking-tight">
                  {formatRupiah(totalPrice)}
                </p>
                {bookingId && (
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Ref ID: <span className="font-mono text-slate-700 dark:text-slate-300">{bookingId}</span>
                  </p>
                )}
                <p className="pt-1 text-[11px] text-slate-500 dark:text-slate-400 max-w-xs text-center leading-relaxed">
                  QRIS dinamis &amp; nomor Virtual Account resmi akan muncul otomatis setelah Anda menekan tombol Bayar di bawah.
                </p>
              </div>

              {/* Banner Notifikasi Error Pembayaran */}
              {paymentError && (
                <div
                  role="alert"
                  aria-live="assertive"
                  className="mb-4 p-3.5 bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 rounded-xl text-rose-800 dark:text-rose-200 text-xs sm:text-sm flex items-start justify-between gap-2.5 animate-in fade-in duration-200 text-left"
                >
                  <div className="flex items-start gap-2.5">
                    <AlertCircle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
                    <div>
                      <p className="font-bold">Pembayaran Gagal Diproses</p>
                      <p className="text-xs text-rose-700 dark:text-rose-300 mt-0.5 leading-relaxed">
                        {paymentError}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setPaymentError(null)}
                    className="text-rose-500 hover:text-rose-700 dark:text-rose-400 dark:hover:text-rose-200 p-1 rounded-md transition-colors"
                    aria-label="Tutup pesan error"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              )}

              {/* Banner Status Menunggu Pembayaran Midtrans */}
              {pendingNotice && (
                <div
                  role="status"
                  className="mb-4 p-3.5 bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-800 rounded-xl text-amber-900 dark:text-amber-200 text-xs sm:text-sm flex flex-col gap-2.5 animate-in fade-in duration-200 text-left"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-start gap-2">
                      <Clock className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                      <div>
                        <p className="font-bold flex items-center gap-1.5">
                          <span>{pendingTitle}</span>
                          {isPolling && (
                            <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-amber-700 dark:text-amber-300">
                              <Loader2 className="w-3 h-3 animate-spin" />
                              Menyinkronkan...
                            </span>
                          )}
                        </p>
                        <p className="text-xs text-amber-800 dark:text-amber-300 mt-0.5 leading-relaxed">
                          {pendingNotice}
                        </p>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => setPendingNotice(null)}
                      className="text-amber-600 hover:text-amber-800 dark:text-amber-400 dark:hover:text-amber-200 p-1 rounded-md cursor-pointer"
                      aria-label="Tutup notifikasi"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 pt-1.5 border-t border-amber-200/60 dark:border-amber-800/60">
                    <button
                      type="button"
                      onClick={handleCheckStatus}
                      disabled={isCheckingStatus}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-amber-600 hover:bg-amber-700 text-white font-bold text-xs rounded-lg transition-colors cursor-pointer"
                    >
                      {isCheckingStatus ? (
                        <>
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          <span>Mengecek...</span>
                        </>
                      ) : (
                        <span>Periksa Status Pembayaran</span>
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={handlePay}
                      disabled={isProcessing || !isAgreedToTerms || isCancelledBooking}
                      className="inline-flex items-center gap-1 px-3 py-1.5 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 disabled:opacity-50 disabled:cursor-not-allowed font-medium text-xs rounded-lg transition-colors cursor-pointer"
                    >
                      Ganti Metode Pembayaran
                    </button>
                  </div>
                </div>
              )}

              {/* Persetujuan Syarat & Ketentuan, Privasi, serta Refund */}
              <div className="mb-5 text-left bg-slate-50 dark:bg-slate-800/40 border border-slate-200/80 dark:border-slate-800 rounded-xl p-3 sm:p-3.5">
                <label className="flex items-start gap-2.5 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    id="terms-checkbox"
                    data-testid="terms-checkbox"
                    checked={isAgreedToTerms}
                    onChange={(e) => setIsAgreedToTerms(e.target.checked)}
                    className="mt-0.5 w-4 h-4 rounded border-slate-300 dark:border-slate-600 text-emerald-600 focus:ring-emerald-500 focus:ring-offset-0 cursor-pointer shrink-0"
                  />
                  <span className="text-[11px] sm:text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                    Saya telah membaca dan menyetujui{" "}
                    <a
                      href="/syarat-ketentuan"
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={(e) => e.stopPropagation()}
                      className="font-semibold text-emerald-600 dark:text-emerald-400 hover:underline inline-flex items-center gap-0.5"
                    >
                      Syarat &amp; Ketentuan
                    </a>
                    ,{" "}
                    <a
                      href="/kebijakan-privasi"
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={(e) => e.stopPropagation()}
                      className="font-semibold text-emerald-600 dark:text-emerald-400 hover:underline inline-flex items-center gap-0.5"
                    >
                      Kebijakan Privasi
                    </a>
                    , serta{" "}
                    <a
                      href="/kebijakan-refund"
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={(e) => e.stopPropagation()}
                      className="font-semibold text-emerald-600 dark:text-emerald-400 hover:underline inline-flex items-center gap-0.5"
                    >
                      Kebijakan Refund &amp; Escrow
                    </a>{" "}
                    KosPasti.
                  </span>
                </label>
              </div>

              {/* Metode Pembayaran yang Didukung Midtrans */}
              <div className="mb-5 flex flex-wrap items-center justify-center gap-1.5 text-[10px] text-slate-500 dark:text-slate-400">
                <span className="font-semibold text-slate-700 dark:text-slate-300 mr-1 flex items-center gap-1">
                  <CreditCard className="w-3 h-3 text-emerald-600" />
                  Kanal Resmi:
                </span>
                <span className="bg-slate-100 dark:bg-slate-800 px-2 py-0.5 rounded font-mono font-bold text-slate-700 dark:text-slate-300">
                  QRIS (GoPay/ShopeePay/OVO)
                </span>
                <span className="bg-slate-100 dark:bg-slate-800 px-2 py-0.5 rounded font-bold text-slate-700 dark:text-slate-300">
                  BCA VA
                </span>
                <span className="bg-slate-100 dark:bg-slate-800 px-2 py-0.5 rounded font-bold text-slate-700 dark:text-slate-300">
                  BRI VA
                </span>
                <span className="bg-slate-100 dark:bg-slate-800 px-2 py-0.5 rounded font-bold text-slate-700 dark:text-slate-300">
                  Mandiri VA
                </span>
                <span className="bg-slate-100 dark:bg-slate-800 px-2 py-0.5 rounded font-bold text-slate-700 dark:text-slate-300">
                  BNI VA
                </span>
              </div>

              {/* Tombol Pembayaran Midtrans Snap */}
              <button
                type="button"
                onClick={handlePay}
                disabled={isProcessing || !isAgreedToTerms || isCancelledBooking}
                data-testid="pay-button"
                className="w-full py-3.5 px-4 bg-emerald-600 hover:bg-emerald-700 active:bg-emerald-800 text-white font-bold rounded-xl transition-all shadow-md shadow-emerald-500/20 disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2 cursor-pointer"
              >
                {isProcessing ? (
                  <>
                    <Loader2 className="w-5 h-5 animate-spin" />
                    <span>Memproses...</span>
                  </>
                ) : (
                  <>
                    <Wallet className="w-4 h-4" />
                    <span>
                      {booking?.isRenewal
                        ? "Bayar Perpanjangan Sewa Sekarang (QRIS & VA)"
                        : "Bayar DP Sekarang (QRIS & VA Midtrans)"}
                    </span>
                  </>
                )}
              </button>

              {/* Tombol Sekunder: Cek Status Manual (ditampilkan saat banner pending belum muncul) */}
              {!pendingNotice && (
                <button
                  type="button"
                  onClick={handleCheckStatus}
                  disabled={isCheckingStatus || isProcessing}
                  data-testid="check-status-button"
                  className="mt-2.5 w-full py-2.5 px-4 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200/80 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 font-semibold text-xs sm:text-sm rounded-xl border border-slate-200/80 dark:border-slate-700 transition-all active:scale-95 disabled:opacity-50 flex items-center justify-center gap-2 cursor-pointer"
                >
                  {isCheckingStatus ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>Memeriksa Status...</span>
                    </>
                  ) : (
                    <>
                      <RefreshCw className="w-4 h-4" />
                      <span>Periksa Status Pembayaran</span>
                    </>
                  )}
                </button>
              )}

              {/* Petunjuk Lembut jika Belum Dicentang */}
              {!isAgreedToTerms && !isProcessing && (
                <p className="mt-2.5 text-[11px] text-slate-400 dark:text-slate-500 text-center animate-in fade-in duration-200">
                  Centang persetujuan di atas untuk melanjutkan pembayaran.
                </p>
              )}
            </div>
          </div>
        </div>

        {/* Footer Info */}
        <p className="text-center text-xs text-slate-400 dark:text-slate-500 mt-8">
          KosPasti Instant Checkout &bull; Pembayaran Otomatis &amp; Terverifikasi Midtrans Snap
        </p>
      </div>

      {/* Midtrans Snap Script Tag */}
      <Script
        src={
          process.env.NEXT_PUBLIC_MIDTRANS_IS_PRODUCTION === "true"
            ? "https://app.midtrans.com/snap/snap.js"
            : "https://app.sandbox.midtrans.com/snap/snap.js"
        }
        data-client-key={process.env.NEXT_PUBLIC_MIDTRANS_CLIENT_KEY || ""}
        strategy="afterInteractive"
      />
          {/* Floating Customer Support WhatsApp Widget */}
      {booking && (
        <CustomerSupportWidget
          bookingId={booking.id}
          propertyName={booking.property?.name}
        />
      )}
    </div>
  );
}

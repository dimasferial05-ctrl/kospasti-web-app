# Checklist & Runbook Uji End-to-End Midtrans Sandbox (PAY-12)

Dokumen ini menjadi panduan eksekusi manual dan lampiran bukti uji **15 Skenario Pembayaran, Webhook, Escrow 12 Jam, & Perpanjangan Bulanan** pada lingkungan **Midtrans Sandbox** sebelum aktivasi *Production*.

---

## 1. Prasyarat Lingkungan Sandbox
1. Pastikan variabel environment lokal / staging Vercel berada pada mode **Sandbox** (jangan pernah menyertakan nilai key asli di dokumentasi atau repositori):
   - `MIDTRANS_IS_PRODUCTION="false"`
   - `NEXT_PUBLIC_MIDTRANS_IS_PRODUCTION="false"`
   - `MIDTRANS_SERVER_KEY="SB-Mid-server-..."`
   - `NEXT_PUBLIC_MIDTRANS_CLIENT_KEY="SB-Mid-client-..."`
   - `IRIS_IS_PRODUCTION="false"` (dan `IRIS_SIMULATION="true"` jika akun Iris Sandbox belum aktif).
2. Pada **Midtrans Sandbox Dashboard -> Settings -> Configuration -> Payment Notification URL**, arahkan ke endpoint webhook publik:
   - `https://<domain-staging-atau-ngrok>/api/webhooks/payment`
3. Gunakan **Midtrans Mock Payment Simulator** (`https://simulator.sandbox.midtrans.com/`) untuk mensimulasikan pembayaran QRIS / Virtual Account / Kartu.

---

## 2. Tabel Eksekusi 15 Skenario Uji Sandbox

| No | Skenario Uji | Langkah Eksekusi | Kriteria Lulus (Expected) | Bukti yang Dilampirkan | Status |
|---:|---|---|---|---|---|
| **1** | **Pembayaran Sukses (`settlement`)** | Buat booking dari halaman detail kos -> bayar via Snap Simulator hingga `settlement`. | Booking `PAID`; `WebhookEvent` tercatat `PROCESSED`; `Payout` **belum** dibuat; WA Magic Link terkirim ke pemilik; `/receipt/[bookingId]` tampil badge **LUNAS** + tanda tangan resmi. | Screenshot `/receipt/[id]`, log webhook `200`, screenshot WA/notifikasi | [ ] |
| **2** | **Transaksi Tertunda (`pending`)** | Pilih VA/QRIS di Snap, tutup tanpa membayar. | Webhook `pending` dibalas `200 OK`; booking tetap `PENDING`; stok kamar belum bertambah kembali. | Log webhook `200`, screenshot status `PENDING` | [ ] |
| **3** | **Pembayaran Ditolak (`deny`)** | Uji kartu ditolak di Midtrans Simulator (`transaction_status: deny`). | Status booking `CANCELLED`; `available_rooms` pulih `+1`; `MagicLink` terkait dinonaktifkan. | Log webhook `200`, screenshot DB `available_rooms` | [ ] |
| **4** | **Pembayaran Kedaluwarsa (`expire`)** | Simulasikan `expire` pada transaksi Sandbox / Simulator. | Status booking `CANCELLED`; `available_rooms` pulih `+1`; `MagicLink` nonaktif. | Log webhook `200`, screenshot status `CANCELLED` | [ ] |
| **5** | **Pembayaran Dibatalkan (`cancel`)** | Batalkan transaksi dari Midtrans Dashboard / API (`cancel`). | Status booking `CANCELLED`; `available_rooms` pulih `+1`. | Log webhook `200`, screenshot UI Riwayat | [ ] |
| **6** | **Webhook Duplikat (Idempotency)** | Kirim ulang payload webhook `settlement` identik 2x (`transaction_id` & `transaction_status` sama). | Request ke-2 merespons `200 OK` idempoten; stok tidak berkurang lagi; WA tidak terkirim ganda. | Response JSON ke-2 & log server | [ ] |
| **7** | **Invalid `signature_key`** | Kirim `POST /api/webhooks/payment` dengan `signature_key` acak. | Ditolak **HTTP `401`** (`Invalid signature key`); status DB tidak berubah. | Response `401` | [ ] |
| **8** | **Nominal `gross_amount` Tidak Cocok** | Kirim webhook dengan `gross_amount` diubah namun `signature_key` valid. | Ditolak **HTTP `422`**; status booking tidak berubah. | Response `422` | [ ] |
| **9** | **Invalid / Stale `order_id`** | Kirim webhook dengan `order_id` fiktif dan `order_id` percobaan Snap lama yang `expire`. | Diakui aman (**HTTP `200` `IGNORED`**) tanpa membatalkan/melunaskan booking aktif. | Response `200` (`IGNORED`) & log | [ ] |
| **10** | **Refresh / Close Popup Snap** | Klik *"Bayar Sekarang"* lalu tutup popup Snap (`onClose`) atau refresh halaman `/checkout/[bookingId]`. | Muncul panduan lanjutan + tombol *"Periksa Status Pembayaran"*; tidak ada QRIS statis palsu; `snap_token` aktif digunakan ulang. | Screenshot modal/halaman checkout | [ ] |
| **11** | **Delayed Webhook via `/sync-status`** | Bayar di Simulator ketika webhook dimatikan/tertunda, lalu klik *"Periksa Status Pembayaran"* (`GET /api/bookings/[id]/sync-status`). | Status otomatis tersinkron ke `PAID` dari Midtrans Core API dan menjalankan `fulfillPaidBooking()`. | Response `/sync-status` & `/receipt/[id]` | [ ] |
| **12** | **Escrow 12 Jam Pasca Check-in** | Konfirmasi check-in (`COMPLETED`), jalankan cron `/api/cron/booking-lifecycle` saat `< 12 jam`, lalu setelah `>= 12 jam`. | `< 12 jam`: `Payout` belum dibuat. `>= 12 jam`: `Payout` (`PAYOUT_PENDING`) terbentuk dengan komisi `5%` booking awal. | Log cron & record `Payout` | [ ] |
| **13** | **Dispute `<= 12 Jam` vs `> 12 Jam`** | Ajukan komplain lewat `POST /api/user/bookings/[id]/dispute` saat `<= 12 jam`, lalu uji saat `> 12 jam`. | `<= 12 jam` -> `DISPUTED` (escrow ditahan); `> 12 jam` -> ditolak `400`. | Response `200` & `400` | [ ] |
| **14** | **Renewal `0%` Komisi & Batched Payout** | Jalankan `/api/cron/billing-invoices`, lunasi `Invoice` (`INV__...`), lalu cairkan di `/admin/payouts` tab **Pencairan Kolektif**. | `Invoice` ber-komisi `0%`; pelunasan masuk `PayoutBatch`; admin mencairkan 1x transfer Iris (`PAYOUT_PAID`); dasbor mitra tampil `0%`. | Screenshot `/admin/payouts`, `/partner/dashboard/payouts` | [ ] |
| **15** | **Invoice `OVERDUE` & Reminder** | Set `due_date` invoice `PENDING` ke masa lampau lalu jalankan `/api/cron/billing-invoices`. | Status `Invoice` otomatis berubah menjadi `OVERDUE` dan pengingat H-7/H-3 tidak terduplikasi. | Log cron & record `Invoice` | [ ] |

---

## 3. Verifikasi Regresi Otomatis (Vitest)
Seluruh 15 skenario di atas beserta guard regresi **penguncian stok kamar** dan **WhatsApp Magic Link** juga diverifikasi secara otomatis melalui integration test suite:
- File: `test/midtrans-e2e-15-scenarios.test.ts`
- Perintah:
  ```powershell
  $env:TEST_OFFLINE="true"; npx vitest run test/midtrans-e2e-15-scenarios.test.ts
  ```

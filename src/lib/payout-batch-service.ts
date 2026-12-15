import crypto from "crypto";
import type { Prisma } from "@prisma/client";

export const PAYOUT_BATCH_PENDING_STATUS = "BATCH_PENDING";

export interface EnqueueInvoicePayoutInput {
  id: string;
  owner_id: string;
  amount: number;
  platform_fee?: number | null;
  net_owner_amount?: number | null;
}

export interface EnqueueInvoicePayoutResult {
  payoutId: string;
  batchId: string;
  netAmount: number;
  createdNewPayout: boolean;
}

/**
 * Membangun kode batch unik per bulan & pemilik kos.
 * Contoh: BATCH-202612-OWN123-A9F2
 */
export function generatePayoutBatchCode(
  ownerId: string,
  referenceDate: Date = new Date()
): string {
  const ym = referenceDate.toISOString().slice(0, 7).replace("-", "");
  const ownerSnippet =
    ownerId
      .replace(/[^a-zA-Z0-9]/g, "")
      .slice(0, 6)
      .toUpperCase() || "OWNER";
  const randSuffix = crypto.randomBytes(2).toString("hex").toUpperCase();
  return `BATCH-${ym}-${ownerSnippet}-${randSuffix}`;
}

/**
 * Memasukkan Invoice bulanan yang baru lunas ke antrean pencairan kolektif pemilik kos:
 * - Idempoten berdasarkan Payout.invoice_id (@unique)
 * - Nominal bersih 100% sewa (komisi 0%, payout_type = "MONTHLY_RENEWAL")
 * - Otomatis menggabungkan ke PayoutBatch aktif berstatus "BATCH_PENDING" milik owner
 *   (atau membuat PayoutBatch baru jika belum ada), lalu mengakumulasi total_amount & total_items.
 * Wajib dijalankan di dalam transaksi Prisma (tx).
 */
export async function enqueueInvoiceToPayoutBatch(
  tx: Prisma.TransactionClient,
  invoice: EnqueueInvoicePayoutInput,
  referenceDate: Date = new Date()
): Promise<EnqueueInvoicePayoutResult> {
  const grossAmount = Math.max(0, Math.round(invoice.amount || 0));
  const platformFee = Math.max(0, Math.round(invoice.platform_fee || 0));
  const netAmount =
    typeof invoice.net_owner_amount === "number" &&
    invoice.net_owner_amount > 0
      ? Math.round(invoice.net_owner_amount)
      : Math.max(0, grossAmount - platformFee);

  // 1. Cek idempotensi: jika Payout untuk invoice_id ini sudah ada, jangan buat ulang
  const existingPayout = await tx.payout.findUnique({
    where: { invoice_id: invoice.id },
  });

  if (existingPayout) {
    return {
      payoutId: existingPayout.id,
      batchId: existingPayout.batch_id || "",
      netAmount: existingPayout.net_amount || netAmount,
      createdNewPayout: false,
    };
  }

  // 2. Cari PayoutBatch aktif (BATCH_PENDING) milik pemilik kos; buat baru jika belum ada
  let batch = await tx.payoutBatch.findFirst({
    where: {
      owner_id: invoice.owner_id,
      status: PAYOUT_BATCH_PENDING_STATUS,
    },
    orderBy: { created_at: "desc" },
  });

  if (!batch) {
    batch = await tx.payoutBatch.create({
      data: {
        batch_code: generatePayoutBatchCode(invoice.owner_id, referenceDate),
        owner_id: invoice.owner_id,
        total_amount: 0,
        total_items: 0,
        status: PAYOUT_BATCH_PENDING_STATUS,
        disbursement_provider: "MIDTRANS_IRIS",
      },
    });
  }

  // 3. Buat item Payout bertipe MONTHLY_RENEWAL yang terhubung ke Invoice dan PayoutBatch
  const createdPayout = await tx.payout.create({
    data: {
      booking_id: null,
      invoice_id: invoice.id,
      owner_id: invoice.owner_id,
      payout_type: "MONTHLY_RENEWAL",
      batch_id: batch.id,
      amount: netAmount,
      gross_amount: grossAmount,
      platform_fee: platformFee,
      net_amount: netAmount,
      status: "PAYOUT_PENDING",
    },
  });

  // 4. Akumulasi total_amount dan total_items pada PayoutBatch secara atomik
  await tx.payoutBatch.update({
    where: { id: batch.id },
    data: {
      total_amount: { increment: netAmount },
      total_items: { increment: 1 },
    },
  });

  // 5. Simpan referensi payout_id pada Invoice
  await tx.invoice.update({
    where: { id: invoice.id },
    data: { payout_id: createdPayout.id },
  });

  return {
    payoutId: createdPayout.id,
    batchId: batch.id,
    netAmount,
    createdNewPayout: true,
  };
}

/**
 * Mengeluarkan Payout berstatus PAYOUT_PENDING dari PayoutBatch (BATCH_PENDING)
 * apabila Invoice yang bersangkutan di-refund melalui webhook Midtrans.
 */
export async function detachRefundedInvoicePayoutFromBatch(
  tx: Prisma.TransactionClient,
  invoiceId: string
): Promise<void> {
  const existingPayout = await tx.payout.findUnique({
    where: { invoice_id: invoiceId },
  });

  if (!existingPayout || existingPayout.status !== "PAYOUT_PENDING") {
    return;
  }

  const cancelled = await tx.payout.updateMany({
    where: {
      id: existingPayout.id,
      status: "PAYOUT_PENDING",
    },
    data: {
      status: "PAYOUT_FAILED",
      batch_id: null,
      notes: "Dibatalkan otomatis karena invoice di-refund melalui Midtrans.",
    },
  });

  if (cancelled.count > 0 && existingPayout.batch_id) {
    const batch = await tx.payoutBatch.findUnique({
      where: { id: existingPayout.batch_id },
    });

    if (batch && batch.status === PAYOUT_BATCH_PENDING_STATUS) {
      await tx.payoutBatch.update({
        where: { id: batch.id },
        data: {
          total_amount: Math.max(
            0,
            batch.total_amount - existingPayout.net_amount
          ),
          total_items: Math.max(0, batch.total_items - 1),
        },
      });
    }
  }
}

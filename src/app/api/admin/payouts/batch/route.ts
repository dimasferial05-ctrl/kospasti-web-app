import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import {
  isValidAdminRequest,
  createAdminUnauthorizedResponse,
} from "@/lib/admin-auth";
import { createDisbursement } from "@/lib/disbursement";
import { notifyPayoutProcessed } from "@/lib/notifications";
import { PAYOUT_BATCH_PENDING_STATUS } from "@/lib/payout-batch-service";

export async function GET(request: NextRequest) {
  try {
    if (!isValidAdminRequest(request)) {
      return createAdminUnauthorizedResponse(
        "Unauthorized: Akses ditolak. Anda harus login sebagai admin."
      );
    }

    const { searchParams } = new URL(request.url);
    const statusFilter = searchParams.get("status")?.trim();

    const batches = await prisma.payoutBatch.findMany({
      where:
        statusFilter && statusFilter !== "ALL" ? { status: statusFilter } : {},
      include: {
        owner: {
          include: {
            payout_method: true,
          },
        },
        payouts: {
          include: {
            invoice: {
              select: {
                id: true,
                invoice_number: true,
                month_period: true,
                booking: {
                  select: {
                    student_name: true,
                    property: { select: { id: true, name: true } },
                  },
                },
              },
            },
            booking: {
              select: {
                id: true,
                student_name: true,
                property: { select: { id: true, name: true } },
              },
            },
          },
          orderBy: { created_at: "asc" },
        },
      },
      orderBy: { created_at: "desc" },
    });

    return NextResponse.json(
      {
        success: true,
        data: batches,
      },
      { status: 200 }
    );
  } catch (error) {
    console.error("[ADMIN PAYOUT BATCH GET ERROR]:", error);
    return NextResponse.json(
      {
        success: false,
        error: "Terjadi kesalahan internal saat mengambil daftar batch payout.",
      },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    if (!isValidAdminRequest(request)) {
      return createAdminUnauthorizedResponse(
        "Unauthorized: Akses ditolak. Anda harus login sebagai admin."
      );
    }

    const body = await request.json().catch(() => ({}));
    const cleanBatchId =
      typeof body?.batchId === "string" ? body.batchId.trim() : "";
    const cleanOwnerId =
      typeof body?.ownerId === "string" ? body.ownerId.trim() : "";
    const notes = typeof body?.notes === "string" ? body.notes.trim() : null;

    if (!cleanBatchId && !cleanOwnerId) {
      return NextResponse.json(
        {
          success: false,
          error: "batchId atau ownerId wajib diisi.",
        },
        { status: 400 }
      );
    }

    const batchInclude = {
      owner: {
        include: {
          payout_method: true,
        },
      },
      payouts: {
        where: { status: "PAYOUT_PENDING" },
        orderBy: { created_at: "asc" as const },
      },
    };

    const batch = cleanBatchId
      ? await prisma.payoutBatch.findUnique({
          where: { id: cleanBatchId },
          include: batchInclude,
        })
      : await prisma.payoutBatch.findFirst({
          where: {
            owner_id: cleanOwnerId,
            status: PAYOUT_BATCH_PENDING_STATUS,
          },
          orderBy: { created_at: "desc" },
          include: batchInclude,
        });

    if (!batch) {
      return NextResponse.json(
        {
          success: false,
          error: "PayoutBatch tidak ditemukan.",
        },
        { status: 404 }
      );
    }

    if (batch.status !== PAYOUT_BATCH_PENDING_STATUS) {
      return NextResponse.json(
        {
          success: false,
          error: `Status batch tidak valid (${batch.status}). Hanya batch berstatus BATCH_PENDING yang dapat diproses.`,
        },
        { status: 400 }
      );
    }

    if (!batch.owner || !batch.owner_id) {
      return NextResponse.json(
        {
          success: false,
          error: "Data pemilik kos pada batch tidak valid.",
        },
        { status: 400 }
      );
    }

    if (!batch.payouts || batch.payouts.length === 0) {
      return NextResponse.json(
        {
          success: false,
          error:
            "Tidak ada item payout tertunda (PAYOUT_PENDING) di dalam batch ini.",
        },
        { status: 400 }
      );
    }

    const payoutMethod = batch.owner.payout_method;
    if (!payoutMethod) {
      return NextResponse.json(
        {
          success: false,
          error: "Mitra belum mendaftarkan metode/rekening pencairan dana.",
        },
        { status: 400 }
      );
    }

    if (!payoutMethod.is_verified) {
      return NextResponse.json(
        {
          success: false,
          error:
            "Rekening mitra belum diverifikasi oleh admin. Harap verifikasi rekening terlebih dahulu.",
        },
        { status: 400 }
      );
    }

    // Kunci atomik BATCH_PENDING -> PROCESSING terlebih dahulu untuk mencegah race condition & double-transfer
    const locked = await prisma.payoutBatch.updateMany({
      where: {
        id: batch.id,
        status: PAYOUT_BATCH_PENDING_STATUS,
      },
      data: {
        status: "PROCESSING",
      },
    });

    if (locked.count === 0) {
      return NextResponse.json(
        {
          success: false,
          error:
            "Batch pencairan sedang diproses atau sudah selesai dicairkan.",
        },
        { status: 409 }
      );
    }

    // Re-query item PAYOUT_PENDING setelah lock berhasil agar snapshot tidak stale
    const lockedPayouts = await prisma.payout.findMany({
      where: {
        batch_id: batch.id,
        status: "PAYOUT_PENDING",
      },
      orderBy: { created_at: "asc" },
    });

    const pendingPayoutIds = lockedPayouts.map((p) => p.id);
    const totalTransferAmount = lockedPayouts.reduce(
      (sum, p) => sum + (p.net_amount || p.amount || 0),
      0
    );

    if (pendingPayoutIds.length === 0 || totalTransferAmount <= 0) {
      await prisma.payoutBatch.update({
        where: { id: batch.id },
        data: {
          status: PAYOUT_BATCH_PENDING_STATUS,
          total_amount: 0,
          total_items: 0,
        },
      });
      return NextResponse.json(
        {
          success: false,
          error:
            pendingPayoutIds.length === 0
              ? "Tidak ada item payout tertunda (PAYOUT_PENDING) di dalam batch ini."
              : "Total nominal pencairan batch tidak valid.",
        },
        { status: 400 }
      );
    }

    const sortedPayoutIds = [...pendingPayoutIds].sort().join(",");
    const attemptMarker =
      batch.updated_at instanceof Date ? batch.updated_at.toISOString() : "init";
    const idempotencyDigest = crypto
      .createHash("sha256")
      .update(
        `${batch.id}|${sortedPayoutIds}|${totalTransferAmount}|${attemptMarker}`
      )
      .digest("hex")
      .slice(0, 16);
    const idempotencyKey = `batch-${batch.id.slice(0, 12)}-${idempotencyDigest}`;

    // Eksekusi 1x transfer Midtrans Iris untuk seluruh item dalam batch
    let disbursementResult;
    try {
      disbursementResult = await createDisbursement({
        payoutId: batch.id,
        amount: totalTransferAmount,
        bankName: payoutMethod.bank_name,
        accountNumber: payoutMethod.account_number,
        accountHolder: payoutMethod.account_holder,
        notes:
          notes ||
          `Batched Payout ${batch.batch_code} (${pendingPayoutIds.length} tagihan)`,
        ownerEmail: batch.owner.email,
        idempotencyKey,
      });
    } catch (gatewayErr: unknown) {
      const errMsg =
        gatewayErr instanceof Error
          ? gatewayErr.message
          : "Gagal menghubungi Midtrans Iris";
      await prisma.payoutBatch.update({
        where: { id: batch.id },
        data: {
          status: PAYOUT_BATCH_PENDING_STATUS,
          disbursement_status: "failed",
          disbursement_error: errMsg.slice(0, 500),
        },
      });
      return NextResponse.json(
        {
          success: false,
          error:
            "Pencairan batch gagal karena kesalahan konfigurasi atau koneksi gateway.",
        },
        { status: 502 }
      );
    }

    if (!disbursementResult.success || disbursementResult.status === "failed") {
      await prisma.payoutBatch.update({
        where: { id: batch.id },
        data: {
          status: PAYOUT_BATCH_PENDING_STATUS,
          disbursement_status: "failed",
          disbursement_error: (
            disbursementResult.error ||
            "Transfer ditolak atau gagal di Midtrans Iris"
          ).slice(0, 500),
        },
      });

      return NextResponse.json(
        {
          success: false,
          error: `Pencairan batch via Midtrans Iris gagal: ${disbursementResult.error || "Transfer ditolak oleh gateway."}`,
        },
        { status: 502 }
      );
    }

    const snapshot = JSON.stringify({
      bank_name: payoutMethod.bank_name,
      account_number: payoutMethod.account_number,
      account_holder: payoutMethod.account_holder,
      verified_at: payoutMethod.verified_at,
      disbursement_ref: disbursementResult.referenceNo || null,
      disbursement_provider: disbursementResult.provider,
      is_simulated: disbursementResult.isSimulated,
      batch_code: batch.batch_code,
    });

    const now = new Date();
    const resolvedNotes =
      notes ||
      batch.notes ||
      (disbursementResult.isSimulated
        ? `Pencairan batch ${batch.batch_code} via Midtrans Iris (Simulator Mode).`
        : `Pencairan batch ${batch.batch_code} berhasil via Midtrans Iris.`);

    const linkedBookingIds = lockedPayouts
      .map((p) => p.booking_id)
      .filter((id): id is string => Boolean(id));

    let updatedBatch;
    try {
      updatedBatch = await prisma.$transaction(async (tx) => {
        const updated = await tx.payoutBatch.update({
          where: { id: batch.id },
          data: {
            status: "COMPLETED",
            total_amount: totalTransferAmount,
            total_items: pendingPayoutIds.length,
            disbursement_reference_no: disbursementResult.referenceNo || null,
            disbursement_status: disbursementResult.status || "completed",
            disbursement_provider: disbursementResult.provider || "MIDTRANS_IRIS",
            disbursement_error: null,
            processed_at: now,
            processed_by: "Admin KosPasti",
            notes: resolvedNotes,
          },
        });

        await tx.payout.updateMany({
          where: {
            id: { in: pendingPayoutIds },
            status: "PAYOUT_PENDING",
          },
          data: {
            status: "PAYOUT_PAID",
            disbursement_id: disbursementResult.disbursementId || null,
            disbursement_reference_no: disbursementResult.referenceNo || null,
            disbursement_status: disbursementResult.status || "completed",
            disbursement_provider: disbursementResult.provider || "MIDTRANS_IRIS",
            disbursement_error: null,
            processed_at: now,
            processed_by: "Admin KosPasti",
            payout_method_snapshot: snapshot,
            notes: resolvedNotes,
          },
        });

        if (linkedBookingIds.length > 0) {
          await tx.booking.updateMany({
            where: { id: { in: linkedBookingIds } },
            data: { status: "PAYOUT_PAID" },
          });
        }

        return updated;
      });
    } catch (txErr) {
      console.error("[CRITICAL RECONCILIATION - PAYOUT BATCH]:", {
        batchId: batch.id,
        batchCode: batch.batch_code,
        referenceNo: disbursementResult.referenceNo || null,
        totalTransferAmount,
        pendingPayoutIds,
        error: txErr instanceof Error ? txErr.message : txErr,
      });
      throw txErr;
    }

    try {
      await notifyPayoutProcessed({
        ownerName: batch.owner.name,
        ownerWhatsapp: batch.owner.whatsapp_number,
        amount: totalTransferAmount,
        bankName: payoutMethod.bank_name,
        accountNumber: payoutMethod.account_number,
        ownerId: batch.owner_id,
        referenceNo: disbursementResult.referenceNo || null,
      });
    } catch (notifyErr) {
      console.warn(
        "[ADMIN PAYOUT BATCH NOTIFY WARNING]:",
        notifyErr
      );
    }

    return NextResponse.json(
      {
        success: true,
        message: `Pencairan batch ${batch.batch_code} (${pendingPayoutIds.length} item) sebesar Rp ${totalTransferAmount.toLocaleString("id-ID")} berhasil ditransfer ke rekening mitra (${disbursementResult.referenceNo}).`,
        data: {
          batch: updatedBatch,
          updatedPayoutCount: pendingPayoutIds.length,
          totalAmount: totalTransferAmount,
          disbursement: {
            referenceNo: disbursementResult.referenceNo,
            status: disbursementResult.status,
            isSimulated: disbursementResult.isSimulated,
          },
        },
      },
      { status: 200 }
    );
  } catch (error) {
    console.error("[ADMIN PAYOUT BATCH POST ERROR]:", error);
    return NextResponse.json(
      {
        success: false,
        error:
          "Terjadi kesalahan internal pada server saat memproses batch payout.",
      },
      { status: 500 }
    );
  }
}

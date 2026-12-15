import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextRequest } from "next/server";
import {
  GET as getBatches,
  POST as processBatch,
} from "@/app/api/admin/payouts/batch/route";
import AdminPayoutsPage from "@/app/admin/payouts/page";
import { prisma } from "@/lib/prisma";
import * as adminAuthLib from "@/lib/admin-auth";
import * as disbursementLib from "@/lib/disbursement";
import * as notificationsLib from "@/lib/notifications";

vi.mock("@/lib/notifications", () => ({
  notifyPayoutProcessed: vi.fn().mockResolvedValue({ success: true }),
}));

function makeBatchFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: "batch-uuid-1",
    batch_code: "BATCH-202612-OWN1-AB12",
    owner_id: "owner-1",
    total_amount: 1750000,
    total_items: 2,
    status: "BATCH_PENDING",
    notes: null,
    owner: {
      id: "owner-1",
      name: "Pak Budi",
      whatsapp_number: "081234567890",
      email: "budi@kos.id",
      payout_method: {
        id: "pm-1",
        bank_name: "BCA",
        account_number: "1234567890",
        account_holder: "BUDI SANTOSO",
        is_verified: true,
        verified_at: new Date("2026-12-01T00:00:00.000Z"),
      },
    },
    payouts: [
      {
        id: "pay-inv-1",
        booking_id: null,
        invoice_id: "inv-1",
        net_amount: 850000,
        amount: 850000,
        status: "PAYOUT_PENDING",
      },
      {
        id: "pay-inv-2",
        booking_id: null,
        invoice_id: "inv-2",
        net_amount: 900000,
        amount: 900000,
        status: "PAYOUT_PENDING",
      },
    ],
    ...overrides,
  };
}

describe("Admin Batched Payout API & UI (PAY-10 / #472)", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.restoreAllMocks();
    process.env = {
      ...originalEnv,
      NODE_ENV: "test",
      IRIS_SIMULATION: "true",
    };
    vi.spyOn(adminAuthLib, "isValidAdminRequest").mockReturnValue(true);
    vi.spyOn(notificationsLib, "notifyPayoutProcessed").mockResolvedValue({
      success: true,
    } as never);
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  describe("1. GET /api/admin/payouts/batch", () => {
    it("menolak 401 jika bukan admin", async () => {
      vi.spyOn(adminAuthLib, "isValidAdminRequest").mockReturnValueOnce(false);
      const req = new NextRequest("http://localhost:3000/api/admin/payouts/batch");
      const res = await getBatches(req);
      expect(res.status).toBe(401);
    });

    it("mengembalikan daftar PayoutBatch jika admin valid", async () => {
      const findManySpy = vi
        .spyOn(prisma.payoutBatch, "findMany")
        .mockResolvedValueOnce([makeBatchFixture()] as never);

      const req = new NextRequest(
        "http://localhost:3000/api/admin/payouts/batch?status=BATCH_PENDING"
      );
      const res = await getBatches(req);
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.success).toBe(true);
      expect(body.data).toHaveLength(1);
      expect(findManySpy).toHaveBeenCalledWith(
        expect.objectContaining({ where: { status: "BATCH_PENDING" } })
      );
    });
  });

  describe("2. Validasi, Otorisasi & Guard POST /api/admin/payouts/batch", () => {
    it("menolak 401 jika bukan admin", async () => {
      vi.spyOn(adminAuthLib, "isValidAdminRequest").mockReturnValueOnce(false);
      const req = new NextRequest("http://localhost:3000/api/admin/payouts/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ batchId: "batch-uuid-1" }),
      });

      const res = await processBatch(req);
      expect(res.status).toBe(401);
    });

    it("menolak 400 jika batchId dan ownerId kosong", async () => {
      const req = new NextRequest("http://localhost:3000/api/admin/payouts/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });

      const res = await processBatch(req);
      expect(res.status).toBe(400);
    });

    it("menolak 404 jika PayoutBatch tidak ditemukan", async () => {
      vi.spyOn(prisma.payoutBatch, "findUnique").mockResolvedValueOnce(null);

      const req = new NextRequest("http://localhost:3000/api/admin/payouts/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ batchId: "batch-missing" }),
      });

      const res = await processBatch(req);
      expect(res.status).toBe(404);
    });

    it("menolak 400 jika status batch bukan BATCH_PENDING", async () => {
      vi.spyOn(prisma.payoutBatch, "findUnique").mockResolvedValueOnce(
        makeBatchFixture({ status: "COMPLETED" }) as never
      );

      const req = new NextRequest("http://localhost:3000/api/admin/payouts/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ batchId: "batch-uuid-1" }),
      });

      const res = await processBatch(req);
      expect(res.status).toBe(400);
    });

    it("menolak 400 jika rekening mitra belum diverifikasi (is_verified = false)", async () => {
      const base = makeBatchFixture();
      vi.spyOn(prisma.payoutBatch, "findUnique").mockResolvedValueOnce({
        ...base,
        owner: {
          ...base.owner,
          payout_method: { ...base.owner.payout_method, is_verified: false },
        },
      } as never);

      const req = new NextRequest("http://localhost:3000/api/admin/payouts/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ batchId: "batch-uuid-1" }),
      });

      const res = await processBatch(req);
      const body = await res.json();

      expect(res.status).toBe(400);
      expect(body.error).toContain("belum diverifikasi");
    });

    it("menolak 409 Conflict jika lock atomik BATCH_PENDING -> PROCESSING kalah race (anti-double-transfer)", async () => {
      vi.spyOn(prisma.payoutBatch, "findUnique").mockResolvedValueOnce(
        makeBatchFixture() as never
      );
      vi.spyOn(prisma.payoutBatch, "updateMany").mockResolvedValueOnce({
        count: 0,
      } as never);
      const disburseSpy = vi.spyOn(disbursementLib, "createDisbursement");

      const req = new NextRequest("http://localhost:3000/api/admin/payouts/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ batchId: "batch-uuid-1" }),
      });

      const res = await processBatch(req);
      expect(res.status).toBe(409);
      expect(disburseSpy).not.toHaveBeenCalled();
    });
  });

  describe("3. AC #1 & AC #2: 1x Transfer Midtrans Iris & Update Seluruh Item ke PAYOUT_PAID", () => {
    it("menggabungkan 2+ tagihan bulanan menjadi 1x transfer Iris (IRIS_SIMULATION=true) dan mengubah semua Payout ke PAYOUT_PAID", async () => {
      const batchFixture = makeBatchFixture();
      vi.spyOn(prisma.payoutBatch, "findUnique").mockResolvedValueOnce(
        batchFixture as never
      );
      vi.spyOn(prisma.payoutBatch, "updateMany").mockResolvedValueOnce({
        count: 1,
      } as never);

      const disburseSpy = vi.spyOn(disbursementLib, "createDisbursement");
      const txBatchUpdateSpy = vi.fn().mockResolvedValue({
        ...batchFixture,
        status: "COMPLETED",
      });
      const txPayoutUpdateManySpy = vi.fn().mockResolvedValue({ count: 2 });

      vi.spyOn(prisma, "$transaction").mockImplementationOnce(
        (async (cb: (tx: Record<string, unknown>) => Promise<unknown>) => {
          return cb({
            payoutBatch: { update: txBatchUpdateSpy },
            payout: { updateMany: txPayoutUpdateManySpy },
            booking: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
          });
        }) as never
      );

      const notifySpy = vi.spyOn(notificationsLib, "notifyPayoutProcessed");

      const req = new NextRequest("http://localhost:3000/api/admin/payouts/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          batchId: "batch-uuid-1",
          notes: "Pencairan kolektif Desember",
        }),
      });

      const res = await processBatch(req);
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.success).toBe(true);
      expect(body.data.updatedPayoutCount).toBe(2);
      expect(body.data.totalAmount).toBe(1750000);
      expect(body.data.disbursement.isSimulated).toBe(true);
      expect(body.data.disbursement.referenceNo).toMatch(/^REF-IRIS-/);

      // 1x transfer Midtrans Iris untuk total gabungan 1.750.000
      expect(disburseSpy).toHaveBeenCalledTimes(1);
      expect(disburseSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          payoutId: "batch-uuid-1",
          amount: 1750000,
          bankName: "BCA",
          accountNumber: "1234567890",
        })
      );

      const generatedRefNo = body.data.disbursement.referenceNo as string;
      expect(txBatchUpdateSpy).toHaveBeenCalledWith({
        where: { id: "batch-uuid-1" },
        data: expect.objectContaining({
          status: "COMPLETED",
          total_amount: 1750000,
          total_items: 2,
          disbursement_reference_no: generatedRefNo,
        }),
      });

      expect(txPayoutUpdateManySpy).toHaveBeenCalledWith({
        where: {
          id: { in: ["pay-inv-1", "pay-inv-2"] },
          status: "PAYOUT_PENDING",
        },
        data: expect.objectContaining({
          status: "PAYOUT_PAID",
          disbursement_reference_no: generatedRefNo,
        }),
      });

      expect(notifySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          ownerId: "owner-1",
          amount: 1750000,
          referenceNo: generatedRefNo,
        })
      );
    });
  });

  describe("4. Rollback Saat Midtrans Iris Gagal (502)", () => {
    it("mengembalikan status batch ke BATCH_PENDING jika createDisbursement mengembalikan success=false", async () => {
      vi.spyOn(prisma.payoutBatch, "findUnique").mockResolvedValueOnce(
        makeBatchFixture() as never
      );
      vi.spyOn(prisma.payoutBatch, "updateMany").mockResolvedValueOnce({
        count: 1,
      } as never);
      vi.spyOn(disbursementLib, "createDisbursement").mockResolvedValueOnce({
        success: false,
        isSimulated: false,
        payoutId: "batch-uuid-1",
        status: "failed",
        provider: "MIDTRANS_IRIS",
        error: "Insufficient balance",
      });
      const rollbackSpy = vi
        .spyOn(prisma.payoutBatch, "update")
        .mockResolvedValueOnce({} as never);

      const req = new NextRequest("http://localhost:3000/api/admin/payouts/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ batchId: "batch-uuid-1" }),
      });

      const res = await processBatch(req);
      expect(res.status).toBe(502);
      expect(rollbackSpy).toHaveBeenCalledWith({
        where: { id: "batch-uuid-1" },
        data: expect.objectContaining({
          status: "BATCH_PENDING",
          disbursement_status: "failed",
          disbursement_error: "Insufficient balance",
        }),
      });
    });

    it("mengembalikan status batch ke BATCH_PENDING jika createDisbursement melempar error", async () => {
      vi.spyOn(prisma.payoutBatch, "findUnique").mockResolvedValueOnce(
        makeBatchFixture() as never
      );
      vi.spyOn(prisma.payoutBatch, "updateMany").mockResolvedValueOnce({
        count: 1,
      } as never);
      vi.spyOn(disbursementLib, "createDisbursement").mockRejectedValueOnce(
        new Error("Gateway timeout")
      );
      const rollbackSpy = vi
        .spyOn(prisma.payoutBatch, "update")
        .mockResolvedValueOnce({} as never);

      const req = new NextRequest("http://localhost:3000/api/admin/payouts/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ batchId: "batch-uuid-1" }),
      });

      const res = await processBatch(req);
      expect(res.status).toBe(502);
      expect(rollbackSpy).toHaveBeenCalledWith({
        where: { id: "batch-uuid-1" },
        data: expect.objectContaining({
          status: "BATCH_PENDING",
          disbursement_status: "failed",
          disbursement_error: "Gateway timeout",
        }),
      });
    });
  });

  describe("5. UI Admin Payouts (/admin/payouts) Smoke Test", () => {
    it("merender tab Pencairan Kolektif untuk pengelolaan PayoutBatch", () => {
      const html = renderToStaticMarkup(React.createElement(AdminPayoutsPage));
      expect(html).toContain("Pencairan Kolektif");
    });
  });
});

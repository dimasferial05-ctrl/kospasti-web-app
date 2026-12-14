import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { Prisma } from "@prisma/client";

describe("Prisma Payment Schema Migration: WebhookEvent, PayoutBatch & Commission Snapshot (#464)", () => {
  const schemaPath = path.join(process.cwd(), "prisma", "schema.prisma");
  const schemaContent = fs.readFileSync(schemaPath, "utf-8");

  it("memiliki model WebhookEvent dengan composite unique constraint [transaction_id, transaction_status]", () => {
    expect(Prisma.WebhookEventScalarFieldEnum).toBeDefined();
    expect(Prisma.WebhookEventScalarFieldEnum.transaction_id).toBe("transaction_id");
    expect(Prisma.WebhookEventScalarFieldEnum.transaction_status).toBe("transaction_status");
    expect(Prisma.WebhookEventScalarFieldEnum.order_id).toBe("order_id");
    expect(Prisma.WebhookEventScalarFieldEnum.signature_valid).toBe("signature_valid");
    expect(Prisma.WebhookEventScalarFieldEnum.processing_status).toBe("processing_status");

    expect(schemaContent).toContain("model WebhookEvent");
    expect(schemaContent).toContain("@@unique([transaction_id, transaction_status])");
  });

  it("menambahkan snapshot komisi & latest_order_id pada model Booking", () => {
    expect(Prisma.BookingScalarFieldEnum.latest_order_id).toBe("latest_order_id");
    expect(Prisma.BookingScalarFieldEnum.is_renewal).toBe("is_renewal");
    expect(Prisma.BookingScalarFieldEnum.commission_rate).toBe("commission_rate");
    expect(Prisma.BookingScalarFieldEnum.commission_amount).toBe("commission_amount");
    expect(Prisma.BookingScalarFieldEnum.net_owner_amount).toBe("net_owner_amount");

    expect(schemaContent).toMatch(/latest_order_id\s+String\?\s+@unique/);
    expect(schemaContent).toMatch(/commission_rate\s+Float\s+@default\(0\.05\)/);
    expect(schemaContent).toMatch(/is_renewal\s+Boolean\s+@default\(false\)/);
  });

  it("melengkapi model Invoice dengan platform_fee, service_fee, net_owner_amount, dan payout_id", () => {
    expect(Prisma.InvoiceScalarFieldEnum.platform_fee).toBe("platform_fee");
    expect(Prisma.InvoiceScalarFieldEnum.service_fee).toBe("service_fee");
    expect(Prisma.InvoiceScalarFieldEnum.net_owner_amount).toBe("net_owner_amount");
    expect(Prisma.InvoiceScalarFieldEnum.payout_id).toBe("payout_id");
  });

  it("membuat Payout.booking_id opsional serta menambah invoice_id, payout_type, dan relasi 1-to-many PayoutBatch", () => {
    expect(Prisma.PayoutScalarFieldEnum.booking_id).toBe("booking_id");
    expect(Prisma.PayoutScalarFieldEnum.invoice_id).toBe("invoice_id");
    expect(Prisma.PayoutScalarFieldEnum.payout_type).toBe("payout_type");
    expect(Prisma.PayoutScalarFieldEnum.batch_id).toBe("batch_id");

    expect(Prisma.PayoutBatchScalarFieldEnum).toBeDefined();
    expect(Prisma.PayoutBatchScalarFieldEnum.batch_code).toBe("batch_code");
    expect(Prisma.PayoutBatchScalarFieldEnum.total_amount).toBe("total_amount");
    expect(Prisma.PayoutBatchScalarFieldEnum.total_items).toBe("total_items");
    expect(Prisma.PayoutBatchScalarFieldEnum.status).toBe("status");

    // Verifikasi definisi relasi di DMMF Prisma
    const models = Prisma.dmmf.datamodel.models;
    const payoutModel = models.find((m) => m.name === "Payout");
    const payoutBatchModel = models.find((m) => m.name === "PayoutBatch");

    expect(payoutModel).toBeDefined();
    expect(payoutBatchModel).toBeDefined();

    const bookingIdField = payoutModel?.fields.find((f) => f.name === "booking_id");
    const invoiceIdField = payoutModel?.fields.find((f) => f.name === "invoice_id");
    const batchRelField = payoutModel?.fields.find((f) => f.name === "batch");
    const payoutsRelField = payoutBatchModel?.fields.find((f) => f.name === "payouts");

    expect(bookingIdField?.isRequired).toBe(false);
    expect(invoiceIdField?.isUnique).toBe(true);
    expect(batchRelField?.type).toBe("PayoutBatch");
    expect(payoutsRelField?.type).toBe("Payout");
    expect(payoutsRelField?.isList).toBe(true);
  });
});

import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { verifyOwnerToken } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { resolvePayoutMetrics } from "@/lib/payout-metrics";

export async function GET() {
  try {
    const cookieStore = await cookies();
    const partnerToken = cookieStore.get("partner_token")?.value;

    if (!partnerToken) {
      return NextResponse.json(
        { success: false, error: "Unauthorized: Anda harus login sebagai mitra." },
        { status: 401 }
      );
    }

    const payload = await verifyOwnerToken(partnerToken);
    if (!payload || !payload.ownerId) {
      return NextResponse.json(
        { success: false, error: "Unauthorized: Sesi mitra tidak valid atau telah kedaluwarsa." },
        { status: 401 }
      );
    }

    const payouts = await prisma.payout.findMany({
      where: { owner_id: payload.ownerId },
      include: {
        booking: {
          include: {
            property: true,
            user: true,
          },
        },
        invoice: {
          select: {
            id: true,
            invoice_number: true,
            month_period: true,
            booking: {
              select: {
                student_name: true,
                move_in_date: true,
                checkin_confirmed_at: true,
                property: {
                  select: {
                    id: true,
                    name: true,
                  },
                },
              },
            },
          },
        },
        batch: {
          select: {
            id: true,
            batch_code: true,
            status: true,
          },
        },
      },
      orderBy: { created_at: "desc" },
    });

    const normalizedPayouts = payouts.map((p) => {
      const metrics = resolvePayoutMetrics(p);

      return {
        ...p,
        gross_amount: metrics.gross,
        platform_fee: metrics.fee,
        net_amount: metrics.net,
        commission_rate: metrics.commissionRate,
        commission_amount: metrics.fee,
      };
    });

    return NextResponse.json(
      {
        success: true,
        data: normalizedPayouts,
      },
      { status: 200 }
    );
  } catch (error) {
    console.error("Gagal mengambil daftar payout mitra:", error);
    return NextResponse.json(
      { success: false, error: "Terjadi kesalahan internal pada server." },
      { status: 500 }
    );
  }
}

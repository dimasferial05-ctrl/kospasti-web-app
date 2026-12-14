import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { prisma } from "@/lib/prisma";
import { verifyUserToken } from "@/lib/auth";
import { createInAppNotification } from "@/lib/notifications";
import { calculateBookingFinancials } from "@/lib/midtrans";

export async function POST(request: Request) {
  try {
    // 0. Autentikasi Pengguna: Sesi user_token wajib valid
    const cookieStore = await cookies();
    const userToken = cookieStore.get("user_token")?.value;

    if (!userToken) {
      return NextResponse.json(
        {
          success: false,
          error: "Unauthorized: Anda harus login terlebih dahulu untuk melakukan pemesanan kos.",
        },
        { status: 401 }
      );
    }

    const userPayload = await verifyUserToken(userToken);
    if (!userPayload) {
      return NextResponse.json(
        {
          success: false,
          error: "Unauthorized: Sesi pengguna tidak valid atau telah kedaluwarsa. Silakan login kembali.",
        },
        { status: 401 }
      );
    }

    const body = await request.json().catch(() => null);

    if (!body) {
      return NextResponse.json(
        {
          success: false,
          error: "Payload request tidak valid",
        },
        { status: 400 }
      );
    }

    const { propertyId, studentName, waNumber, moveInDate, roomTypeId } = body;

    // Ambil data profil user dari DB jika data diri tidak disertakan di request body
    const dbUser = await prisma.user.findUnique({
      where: { id: userPayload.userId },
      select: { name: true, whatsapp: true },
    }).catch(() => null);

    const resolvedStudentName = (typeof studentName === "string" && studentName.trim())
      ? studentName.trim()
      : (dbUser?.name || userPayload.name || "").trim();

    const resolvedWaNumber = (typeof waNumber === "string" && waNumber.trim())
      ? waNumber.trim()
      : (dbUser?.whatsapp || userPayload.whatsapp || "").trim();

    if (
      !propertyId ||
      typeof propertyId !== "string" ||
      !propertyId.trim() ||
      !resolvedStudentName ||
      !resolvedWaNumber ||
      !moveInDate ||
      typeof moveInDate !== "string" ||
      !moveInDate.trim()
    ) {
      return NextResponse.json(
        {
          success: false,
          error: "Data booking tidak lengkap. propertyId dan moveInDate wajib diisi serta profil akun harus memiliki Nama dan nomor WhatsApp.",
        },
        { status: 400 }
      );
    }

    if (resolvedWaNumber.length > 15) {
      return NextResponse.json(
        {
          success: false,
          error: "Panjang nomor WhatsApp melebihi batas maksimal (15 karakter)",
        },
        { status: 400 }
      );
    }

    const waRegex = /^(?:\+62|62|0)8[0-9]{8,11}$/;
    if (!waRegex.test(resolvedWaNumber)) {
      return NextResponse.json(
        {
          success: false,
          error: "Format nomor WhatsApp tidak valid",
        },
        { status: 400 }
      );
    }

    const parsedDate = new Date(moveInDate.trim());
    if (isNaN(parsedDate.getTime())) {
      return NextResponse.json(
        {
          success: false,
          error: "Format tanggal moveInDate tidak valid",
        },
        { status: 400 }
      );
    }

    // Validasi Anti-Spam / Double-Booking:
    // Cek apakah pengguna masih memiliki pesanan dengan status PENDING
    const existingPendingBooking = await prisma.booking.findFirst({
      where: {
        user_id: userPayload.userId,
        status: "PENDING",
      },
      include: {
        property: {
          select: {
            id: true,
            name: true,
          },
        },
      },
    });

    if (existingPendingBooking) {
      return NextResponse.json(
        {
          success: false,
          error: "Anda masih memiliki pesanan yang belum dibayar. Silakan lunasi pesanan sebelumnya di menu Profil.",
          hasPendingBooking: true,
          pendingBookingId: existingPendingBooking.id,
          propertyName: existingPendingBooking.property?.name,
        },
        { status: 400 }
      );
    }

    const result = await prisma.$transaction(async (tx) => {
      // Verifikasi ulang di dalam transaksi untuk mencegah race-condition
      const existingPendingInTx = await tx.booking.findFirst({
        where: {
          user_id: userPayload.userId,
          status: "PENDING",
        },
      });

      if (existingPendingInTx) {
        throw new Error("ACTIVE_PENDING_EXISTS");
      }

      let resolvedRoomTypeId: string | null = null;
      if (roomTypeId && typeof roomTypeId === "string" && roomTypeId.trim()) {
        const updatedRoomType = await tx.roomType.updateMany({
          where: {
            id: roomTypeId.trim(),
            property_id: propertyId.trim(),
            available_rooms: { gt: 0 },
          },
          data: {
            available_rooms: { decrement: 1 },
          },
        });

        if (updatedRoomType.count === 0) {
          throw new Error("Tipe kamar sudah penuh atau tidak ditemukan");
        }
        resolvedRoomTypeId = roomTypeId.trim();
      } else {
        // Jika tidak ada roomTypeId yang dikirimkan, periksa apakah properti ini memiliki tipe kamar di database
        const availableRoomType = await tx.roomType.findFirst({
          where: {
            property_id: propertyId.trim(),
            available_rooms: { gt: 0 },
          },
          orderBy: { price_per_month: "asc" },
        });

        if (availableRoomType) {
          // Jika properti memiliki tipe kamar, otomatis kurangi stok tipe kamar yang tersedia
          await tx.roomType.update({
            where: { id: availableRoomType.id },
            data: { available_rooms: { decrement: 1 } },
          });
          resolvedRoomTypeId = availableRoomType.id;
        }
      }

      // 1. Kurangi kamar properti langsung DENGAN SYARAT kamar masih > 0
      const updatedProperty = await tx.property.updateMany({
        where: {
          id: propertyId.trim(),
          available_rooms: { gt: 0 },
        },
        data: {
          available_rooms: { decrement: 1 },
        },
      });

      // 2. Jika count 0, berarti ID salah atau kamar sudah 0 detik itu juga
      if (updatedProperty.count === 0) {
        throw new Error("Kamar sudah penuh atau tidak ditemukan");
      }

      // 3. Ambil tarif sewa dan uang deposit jaminan untuk field amount & security_deposit
      let bookingAmount = 0;
      let securityDeposit = 0;
      if (resolvedRoomTypeId) {
        const roomTypeData = await tx.roomType.findUnique({
          where: { id: resolvedRoomTypeId },
          select: { price_per_month: true, security_deposit: true },
        });
        if (roomTypeData) {
          bookingAmount = roomTypeData.price_per_month;
          securityDeposit = roomTypeData.security_deposit || 0;
        }
      }

      const propData = await tx.property.findUnique({
        where: { id: propertyId.trim() },
        select: { price_per_month: true },
      });

      if (bookingAmount <= 0 && propData?.price_per_month) {
        bookingAmount = propData.price_per_month;
      }

      // Fallback tambahan jika bookingAmount masih 0: cari dari tipe kamar mana pun di properti ini
      if (bookingAmount <= 0) {
        const anyRoomType = await tx.roomType.findFirst({
          where: { property_id: propertyId.trim() },
          orderBy: { price_per_month: "asc" },
        });
        if (anyRoomType) {
          bookingAmount = anyRoomType.price_per_month;
          securityDeposit = anyRoomType.security_deposit || 0;
          if (!resolvedRoomTypeId) {
            resolvedRoomTypeId = anyRoomType.id;
          }
        }
      }

      if (bookingAmount <= 0) {
        throw new Error("Tarif sewa properti ini belum ditentukan oleh pemilik kos.");
      }

      // 4. Hitung snapshot finansial & buat Data Booking jika update kamar di atas berhasil
      const financials = calculateBookingFinancials({
        rentPrice: bookingAmount,
        isRenewal: false,
        securityDeposit,
      });

      const newBooking = await tx.booking.create({
        data: {
          property_id: propertyId.trim(),
          room_type_id: resolvedRoomTypeId,
          student_name: resolvedStudentName,
          student_whatsapp: resolvedWaNumber,
          move_in_date: parsedDate,
          status: "PENDING",
          amount: financials.rentPrice,
          service_fee: financials.serviceFee,
          security_deposit: financials.securityDeposit,
          deposit_status: financials.securityDeposit > 0 ? "HELD" : "NONE",
          is_renewal: false,
          commission_rate: financials.commissionRate,
          commission_amount: financials.commissionAmount,
          net_owner_amount: financials.netOwnerAmount,
          user_id: userPayload.userId,
        },
        include: {
          property: {
            select: {
              name: true,
              owner_id: true,
            },
          },
        },
      });

      return newBooking;
    });

    // Catat notifikasi In-App untuk Mahasiswa & Mitra
    await Promise.all([
      createInAppNotification({
        userId: userPayload.userId,
        title: "Pesanan Kos Dibuat",
        message: `Pesanan kamar di ${result.property?.name || "Kos pilihan Anda"} telah dibuat. Segera selesaikan pembayaran untuk mengamankan kamar.`,
        type: "BOOKING_STATUS",
        link: `/checkout/${result.id}`,
      }),
      result.property?.owner_id
        ? createInAppNotification({
            ownerId: result.property.owner_id,
            title: "Pesanan Baru Masuk",
            message: `${resolvedStudentName} baru saja memesan kamar di ${result.property.name}. Menunggu pembayaran penyewa.`,
            type: "BOOKING_STATUS",
            link: "/partner/dashboard/bookings",
          })
        : Promise.resolve(null),
    ]);

    return NextResponse.json(
      {
        success: true,
        message: "Booking berhasil dibuat",
        data: {
          bookingId: result.id,
        },
      },
      { status: 201 }
    );
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : "";

    if (errorMessage === "ACTIVE_PENDING_EXISTS") {
      return NextResponse.json(
        {
          success: false,
          error: "Anda masih memiliki pesanan yang belum dibayar. Silakan lunasi pesanan sebelumnya di menu Profil.",
          hasPendingBooking: true,
        },
        { status: 400 }
      );
    }
    if (
      errorMessage === "Kamar sudah penuh atau tidak ditemukan" ||
      errorMessage === "Tipe kamar sudah penuh atau tidak ditemukan" ||
      errorMessage === "Kamar sudah penuh" ||
      errorMessage === "Properti tidak ditemukan" ||
      errorMessage.includes("sudah penuh")
    ) {
      return NextResponse.json(
        {
          success: false,
          error: errorMessage,
        },
        { status: 400 }
      );
    }

    console.error("Gagal membuat booking:", error);
    return NextResponse.json(
      {
        success: false,
        error: "Terjadi kesalahan internal pada server",
      },
      { status: 500 }
    );
  }
}

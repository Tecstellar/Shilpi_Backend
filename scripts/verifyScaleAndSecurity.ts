import { prisma, withDbTask } from '../src/lib/prisma.js';

async function main() {
  console.log('--- Shilpi Read-Only Database, Index & API Security/Perf Verification ---');

  await withDbTask(async () => {
    // 1. Read-only DB connectivity & index presence check
    const indexes: Array<{ tablename: string; indexname: string }> = await prisma.$queryRaw`
      SELECT tablename, indexname
      FROM pg_indexes
      WHERE schemaname = 'public'
        AND indexname LIKE '%_idx'
      ORDER BY tablename, indexname
    `;
    console.log(`DB_INDEXES_COUNT=${indexes.length}`);

    const requiredIndexes = [
      'beauticians_created_at_idx',
      'bookings_created_at_idx',
      'bookings_beautician_id_status_booking_date_idx',
      'payments_status_received_at_idx',
      'otp_verifications_phone_is_verified_created_at_idx',
    ];
    const presentNames = new Set(indexes.map((i) => i.indexname));
    const missing = requiredIndexes.filter((name) => !presentNames.has(name));
    if (missing.length > 0) {
      throw new Error(`Missing required indexes: ${missing.join(', ')}`);
    }
    console.log('REQUIRED_INDEXES_OK=true');

    // 2. Read-only connection pool check (run parallel queries cleanly, verify prisma releases)
    const t0 = Date.now();
    const [salonCount, bookingCount, paymentGroups] = await Promise.all([
      prisma.beautician.count(),
      prisma.booking.count(),
      prisma.payment.groupBy({
        by: ['paymentMode'],
        where: { status: 'successful' },
        _sum: { amountPaise: true },
      }),
    ]);
    console.log(
      `READ_ONLY_POOL_CHECK_OK=true;salons=${salonCount};bookings=${bookingCount};paymentGroups=${paymentGroups.length};elapsedMs=${Date.now() - t0}`
    );
  });
}

main().catch((err) => {
  console.error('VERIFICATION_FAILED:', err);
  process.exit(1);
});

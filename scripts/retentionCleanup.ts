import { prisma, withDbTask } from '../src/lib/prisma.js';

const BATCH_SIZE = 500;
const isExecute = process.argv.includes('--execute');

async function main() {
  const now = Date.now();
  const otpCutoff = new Date(now - 7 * 24 * 60 * 60 * 1000);
  const notifCutoff = new Date(now - 30 * 24 * 60 * 60 * 1000);
  const auditCutoff = new Date(now - 90 * 24 * 60 * 60 * 1000);

  await withDbTask(async () => {
    const [otpCandidates, notifCandidates, auditCandidates] = await Promise.all([
      prisma.otpVerification.count({ where: { createdAt: { lt: otpCutoff } } }),
      prisma.notification.count({ where: { isRead: true, createdAt: { lt: notifCutoff } } }),
      prisma.auditLog.count({ where: { timestamp: { lt: auditCutoff } } }),
    ]);

    console.log(
      `RETENTION_MODE=${isExecute ? 'EXECUTE' : 'DRY_RUN'};otp=${otpCandidates};readNotifs=${notifCandidates};auditLogs=${auditCandidates}`
    );

    if (!isExecute) {
      console.log('Dry-run complete. Re-run with --execute off-peak to delete in batches of 500.');
      return;
    }

    // Delete in bounded batches (no VACUUM FULL on live tables)
    const deletedOtp = await prisma.$executeRaw`
      DELETE FROM otp_verifications
      WHERE id IN (
        SELECT id FROM otp_verifications
        WHERE created_at < ${otpCutoff}
        LIMIT ${BATCH_SIZE}
      )
    `;
    const deletedNotifs = await prisma.$executeRaw`
      DELETE FROM notifications
      WHERE id IN (
        SELECT id FROM notifications
        WHERE is_read = true AND created_at < ${notifCutoff}
        LIMIT ${BATCH_SIZE}
      )
    `;
    const deletedAudits = await prisma.$executeRaw`
      DELETE FROM audit_logs
      WHERE id IN (
        SELECT id FROM audit_logs
        WHERE timestamp < ${auditCutoff}
        LIMIT ${BATCH_SIZE}
      )
    `;

    console.log(
      `DELETED_BATCHES:otp=${deletedOtp};readNotifs=${deletedNotifs};auditLogs=${deletedAudits}`
    );
  });
}

main().catch((err) => {
  console.error('RETENTION_FAILED:', err);
  process.exit(1);
});

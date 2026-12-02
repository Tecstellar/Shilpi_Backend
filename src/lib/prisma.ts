import { Prisma, PrismaClient } from '@prisma/client';
import { logger } from './logger.js';

const enableSlowQueryLogs =
  process.env.NODE_ENV !== 'production' || process.env.LOG_SLOW_QUERIES === 'true';

const globalForPrisma = globalThis as unknown as { prisma: PrismaClient };

const prismaLogConfig: Prisma.LogDefinition[] = enableSlowQueryLogs
  ? [
      { emit: 'event', level: 'query' },
      { emit: 'event', level: 'error' },
      { emit: 'event', level: 'warn' },
    ]
  : [
      { emit: 'event', level: 'error' },
      { emit: 'event', level: 'warn' },
    ];

export const prisma =
  globalForPrisma.prisma ||
  new PrismaClient({
    log: prismaLogConfig,
  });

if (process.env.NODE_ENV !== 'production') {
  globalForPrisma.prisma = prisma;
}

if (enableSlowQueryLogs) {
  (prisma as any).$on('query', (e: any) => {
    if (typeof e?.duration === 'number' && e.duration >= 200) {
      logger.warn({ durationMs: e.duration, target: e.target }, 'Slow PostgreSQL query detected');
    }
  });
}

(prisma as any).$on('error', (e: any) => {
  logger.error({ error: e }, 'Database error occurred');
});

export async function withDbTask<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } finally {
    await prisma.$disconnect().catch(() => {});
  }
}

export async function releaseDbConnections(): Promise<void> {
  await prisma.$disconnect().catch(() => {});
}

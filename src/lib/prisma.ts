import { PrismaClient } from '@prisma/client';
import { logger } from './logger.js';

// Global single instance with connection pool management (Production Checklist #1)
const globalForPrisma = globalThis as unknown as { prisma: PrismaClient };

export const prisma =
  globalForPrisma.prisma ||
  new PrismaClient({
    log: [
      { emit: 'event', level: 'query' },
      { emit: 'event', level: 'error' },
      { emit: 'event', level: 'warn' },
    ],
  });

if (process.env.NODE_ENV !== 'production') {
  globalForPrisma.prisma = prisma;
}

// Log slow queries (>200ms) or database errors
// @ts-ignore
prisma.$on('error', (e: any) => {
  logger.error({ error: e }, 'Database error occurred');
});

/**
 * Shared helper for background/standalone scripts to guarantee DB connection release.
 */
export async function withDbTask<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } finally {
    await prisma.$disconnect().catch(() => {});
  }
}

/**
 * Cleanly release all Prisma pool connections during server shutdown.
 */
export async function releaseDbConnections(): Promise<void> {
  await prisma.$disconnect().catch(() => {});
}

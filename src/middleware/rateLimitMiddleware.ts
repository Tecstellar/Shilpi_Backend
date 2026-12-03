import { Request, Response, NextFunction } from 'express';
import { getClientIp } from '../lib/httpUtils.js';
import { prisma } from '../lib/prisma.js';
import { logger } from '../lib/logger.js';

interface RateBucket {
  count: number;
  resetAt: number;
}

export interface RateLimitConsumeResult {
  count: number;
  resetAtMs: number;
}

export interface RateLimitStore {
  consume(key: string, windowMs: number): Promise<RateLimitConsumeResult>;
}

const MAX_RATE_BUCKETS = 10_000;

/**
 * Bounded per-process sliding-window fallback store (used if DB is unavailable or shared=false).
 */
export class MemoryRateLimitStore implements RateLimitStore {
  private buckets = new Map<string, RateBucket>();

  constructor(cleanupIntervalMs: number) {
    setInterval(() => {
      const now = Date.now();
      for (const [key, bucket] of this.buckets.entries()) {
        if (bucket.resetAt <= now) {
          this.buckets.delete(key);
        }
      }
    }, Math.max(60_000, cleanupIntervalMs)).unref();
  }

  async consume(key: string, windowMs: number): Promise<RateLimitConsumeResult> {
    const now = Date.now();
    const existing = this.buckets.get(key);

    if (!existing || existing.resetAt <= now) {
      if (this.buckets.size >= MAX_RATE_BUCKETS) {
        const oldestKey = this.buckets.keys().next().value;
        if (oldestKey) this.buckets.delete(oldestKey);
      }
      const resetAtMs = now + windowMs;
      this.buckets.set(key, { count: 1, resetAt: resetAtMs });
      return { count: 1, resetAtMs };
    }

    existing.count += 1;
    return { count: existing.count, resetAtMs: existing.resetAt };
  }
}

let rateBucketCleanupStarted = false;

function ensureRateBucketCleanup(): void {
  if (rateBucketCleanupStarted) return;
  rateBucketCleanupStarted = true;

  setInterval(async () => {
    try {
      await prisma.rateLimitBucket.deleteMany({
        where: { resetAt: { lt: new Date() } },
      });
    } catch {
      // Non-fatal periodic cleanup
    }
  }, 5 * 60 * 1000).unref();
}

/**
 * PostgreSQL-backed shared store using atomic tagged UPSERT on UNLOGGED rate_limit_buckets.
 * Keeps counts consistent across all PM2 cluster workers and survives worker restarts,
 * with automatic fallback to bounded in-memory store if DB is unreachable.
 */
export class PostgresRateLimitStore implements RateLimitStore {
  private fallback: MemoryRateLimitStore;
  private warnedFallback = false;

  constructor(fallback: MemoryRateLimitStore) {
    this.fallback = fallback;
    ensureRateBucketCleanup();
  }

  async consume(key: string, windowMs: number): Promise<RateLimitConsumeResult> {
    const nextResetAt = new Date(Date.now() + windowMs);
    const trimmedKey = key.slice(0, 160);

    try {
      const rows = await prisma.$queryRaw<Array<{ count: number; reset_at: Date }>>`
        INSERT INTO rate_limit_buckets (bucket_key, count, reset_at)
        VALUES (${trimmedKey}, 1, ${nextResetAt})
        ON CONFLICT (bucket_key) DO UPDATE
        SET count = CASE
              WHEN rate_limit_buckets.reset_at <= NOW() THEN 1
              ELSE rate_limit_buckets.count + 1
            END,
            reset_at = CASE
              WHEN rate_limit_buckets.reset_at <= NOW() THEN ${nextResetAt}
              ELSE rate_limit_buckets.reset_at
            END
        RETURNING count, reset_at
      `;

      const row = rows[0];
      if (row) {
        this.warnedFallback = false;
        return {
          count: Number(row.count),
          resetAtMs: new Date(row.reset_at).getTime(),
        };
      }
    } catch (err) {
      if (!this.warnedFallback) {
        this.warnedFallback = true;
        logger.warn({ err }, 'Shared Postgres rate-limit store unavailable; falling back to memory buckets');
      }
    }

    return this.fallback.consume(trimmedKey, windowMs);
  }
}

/**
 * Distributed-ready sliding-window rate limiter for Express routes.
 * Defaults to the shared PostgreSQL bucket store (override via RATE_LIMIT_SHARED=false).
 */
export function createRateLimiter(options: {
  windowMs: number;
  maxRequests: number;
  message?: string;
  keyPrefix?: string;
  shared?: boolean;
}) {
  const memoryStore = new MemoryRateLimitStore(options.windowMs);
  const useShared =
    options.shared !== undefined
      ? options.shared
      : process.env.RATE_LIMIT_SHARED !== 'false';
  const store: RateLimitStore = useShared ? new PostgresRateLimitStore(memoryStore) : memoryStore;

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const ip = getClientIp(req);
    const key = options.keyPrefix ? `${options.keyPrefix}:${ip}` : ip;

    const { count, resetAtMs } = await store.consume(key, options.windowMs);
    const now = Date.now();
    const remaining = Math.max(0, options.maxRequests - count);

    res.setHeader('X-RateLimit-Limit', String(options.maxRequests));
    res.setHeader('X-RateLimit-Remaining', String(remaining));
    res.setHeader('X-RateLimit-Reset', String(Math.ceil(resetAtMs / 1000)));

    if (count > options.maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((resetAtMs - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      res.status(429).json({
        success: false,
        error: {
          code: 'RATE_LIMIT_EXCEEDED',
          message: options.message || 'Too many requests. Please try again later.',
          retryAfterSeconds: retryAfterSec,
        },
      });
      return;
    }

    next();
  };
}

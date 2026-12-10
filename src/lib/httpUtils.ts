import { Request } from 'express';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isValidUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_REGEX.test(value.trim());
}

/**
 * Safely parse positive integer query parameters without NaN propagation.
 */
export function parsePositiveInt(
  value: unknown,
  fallback: number,
  min = 1,
  max = 500
): number {
  const num = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(num) || Number.isNaN(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

/**
 * Resolve client IP via Express trust-proxy-aware `req.ip` instead of raw spoofing-prone headers.
 */
export function getClientIp(req: Request): string {
  if (typeof req.ip === 'string' && req.ip.trim()) {
    return req.ip.trim();
  }
  return req.socket?.remoteAddress || '127.0.0.1';
}

const DISALLOWED_NAME_SYMBOLS = /[@#$%^*=<>{}[\]\\|~`]/;

/**
 * Reject placeholder/injection symbols in person or studio display names.
 */
export function isValidDisplayName(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length >= 2 && !DISALLOWED_NAME_SYMBOLS.test(trimmed);
}

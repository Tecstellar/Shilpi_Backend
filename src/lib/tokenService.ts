import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { config } from '../config/index.js';
import { prisma } from './prisma.js';
import { logger } from './logger.js';

export interface AccessTokenPayload {
  userId: string;
  beauticianId: string;
  phone: string;
  role: string;
  terminal?: string;
  jti?: string;
  sid?: string;
  tokenUse?: 'access';
  exp?: number;
}

export interface IssuedSessionTokens {
  token: string;
  accessToken: string;
  refreshToken: string;
  expiresInSeconds: number;
  refreshExpiresInSeconds: number;
  sessionId: string;
}

export function hashOpaqueToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

function parseAccessTtlSeconds(expiresIn: string): number {
  const trimmed = expiresIn.trim().toLowerCase();
  const match = /^(\d+)\s*([smhd])?$/.exec(trimmed);
  if (!match) return 900;
  const value = parseInt(match[1], 10);
  const unit = match[2] || 's';
  if (unit === 's') return value;
  if (unit === 'm') return value * 60;
  if (unit === 'h') return value * 3600;
  if (unit === 'd') return value * 86400;
  return 900;
}

export function signShortAccessToken(params: {
  userId: string;
  beauticianId: string;
  phone: string;
  role: string;
  terminal?: string;
  sessionId: string;
}): { token: string; jti: string; expiresInSeconds: number } {
  const jti = crypto.randomUUID();
  const expiresInSeconds = parseAccessTtlSeconds(config.jwt.expiresIn);

  const payload: AccessTokenPayload = {
    userId: params.userId,
    beauticianId: params.beauticianId,
    phone: params.phone,
    role: params.role,
    ...(params.terminal ? { terminal: params.terminal } : {}),
    jti,
    sid: params.sessionId,
    tokenUse: 'access',
  };

  const token = jwt.sign(payload, config.jwt.secret, {
    algorithm: 'HS256',
    expiresIn: expiresInSeconds,
  });

  return { token, jti, expiresInSeconds };
}

/**
 * Issue a short-lived JWT access token (default 15m) paired with a DB-backed rotating refresh token.
 */
export async function issueSessionTokens(params: {
  userId: string;
  beauticianId: string;
  phone: string;
  role: string;
  terminal?: 'app' | 'web';
}): Promise<IssuedSessionTokens> {
  const terminal = params.terminal || 'app';
  const sessionId = crypto.randomUUID();
  const familyId = crypto.randomUUID();
  const refreshToken = crypto.randomBytes(48).toString('base64url');
  const tokenHash = hashOpaqueToken(refreshToken);
  const refreshExpiresInSeconds = config.jwt.refreshExpiresDays * 86400;
  const refreshExpiresAt = new Date(Date.now() + refreshExpiresInSeconds * 1000);

  await prisma.refreshToken.create({
    data: {
      id: sessionId,
      userId: params.userId,
      beauticianId: params.beauticianId,
      familyId,
      tokenHash,
      terminal,
      expiresAt: refreshExpiresAt,
      lastUsedAt: new Date(),
    },
  });

  const signed = signShortAccessToken({
    userId: params.userId,
    beauticianId: params.beauticianId,
    phone: params.phone,
    role: params.role,
    ...(terminal === 'web' ? { terminal: 'web' } : {}),
    sessionId,
  });

  return {
    token: signed.token,
    accessToken: signed.token,
    refreshToken,
    expiresInSeconds: signed.expiresInSeconds,
    refreshExpiresInSeconds,
    sessionId,
  };
}

export type RotateRefreshResult =
  | {
      ok: true;
      tokens: IssuedSessionTokens;
      user: { id: string; phone: string; role: string };
      beautician: any;
    }
  | {
      ok: false;
      code: 'REFRESH_INVALID' | 'REFRESH_EXPIRED' | 'REFRESH_REUSED' | 'STUDIO_SUSPENDED';
      message: string;
    };

/**
 * Atomically rotate a refresh token, detecting token reuse across a session family.
 */
export async function rotateRefreshToken(rawRefreshToken: string): Promise<RotateRefreshResult> {
  const tokenHash = hashOpaqueToken(rawRefreshToken);
  const existing = await prisma.refreshToken.findUnique({
    where: { tokenHash },
    include: {
      user: { select: { id: true, phone: true, role: true, beauticianId: true } },
      beautician: true,
    },
  });

  if (!existing) {
    return { ok: false, code: 'REFRESH_INVALID', message: 'Invalid refresh token.' };
  }

  // Token reuse detection: if a rotated/revoked token is replayed, invalidate the entire family
  if (existing.revokedAt) {
    await prisma.refreshToken.updateMany({
      where: { familyId: existing.familyId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    logger.warn({ userId: existing.userId, familyId: existing.familyId }, 'Refresh token reuse detected; revoked session family');
    return {
      ok: false,
      code: 'REFRESH_REUSED',
      message: 'Session security check failed. Please sign in again.',
    };
  }

  if (existing.expiresAt <= new Date()) {
    return { ok: false, code: 'REFRESH_EXPIRED', message: 'Session expired. Please sign in again.' };
  }

  if (!existing.user || !existing.beautician || existing.beautician.status === 'suspended') {
    return {
      ok: false,
      code: 'STUDIO_SUSPENDED',
      message: 'Studio account is unavailable or suspended.',
    };
  }

  const nextId = crypto.randomUUID();
  const nextRefreshToken = crypto.randomBytes(48).toString('base64url');
  const nextHash = hashOpaqueToken(nextRefreshToken);
  const refreshExpiresInSeconds = config.jwt.refreshExpiresDays * 86400;
  const nextExpiresAt = new Date(Date.now() + refreshExpiresInSeconds * 1000);
  const now = new Date();

  const updated = await prisma.$transaction(async (tx) => {
    const claim = await tx.refreshToken.updateMany({
      where: { id: existing.id, revokedAt: null },
      data: { revokedAt: now, replacedById: nextId, lastUsedAt: now },
    });
    if (claim.count === 0) {
      return false;
    }

    await tx.refreshToken.create({
      data: {
        id: nextId,
        userId: existing.userId,
        beauticianId: existing.beauticianId,
        familyId: existing.familyId,
        tokenHash: nextHash,
        terminal: existing.terminal,
        expiresAt: nextExpiresAt,
        lastUsedAt: now,
      },
    });
    return true;
  });

  if (!updated) {
    await prisma.refreshToken.updateMany({
      where: { familyId: existing.familyId, revokedAt: null },
      data: { revokedAt: now },
    });
    return {
      ok: false,
      code: 'REFRESH_REUSED',
      message: 'Session already refreshed or revoked. Please sign in again.',
    };
  }

  const signed = signShortAccessToken({
    userId: existing.user.id,
    beauticianId: existing.beauticianId,
    phone: existing.user.phone,
    role: existing.user.role,
    ...(existing.terminal === 'web' ? { terminal: 'web' } : {}),
    sessionId: nextId,
  });

  return {
    ok: true,
    tokens: {
      token: signed.token,
      accessToken: signed.token,
      refreshToken: nextRefreshToken,
      expiresInSeconds: signed.expiresInSeconds,
      refreshExpiresInSeconds,
      sessionId: nextId,
    },
    user: {
      id: existing.user.id,
      phone: existing.user.phone,
      role: existing.user.role,
    },
    beautician: existing.beautician,
  };
}

/**
 * Revoke the caller's access token JTI and refresh token (or all devices for the user).
 */
export async function revokeSession(params: {
  accessToken?: string | null;
  refreshToken?: string | null;
  allDevices?: boolean;
}): Promise<{ revoked: boolean; beauticianId?: string }> {
  const now = new Date();
  let userId: string | undefined;
  let beauticianId: string | undefined;
  let sessionId: string | undefined;
  let revoked = false;

  if (params.accessToken) {
    try {
      const decoded = jwt.verify(params.accessToken, config.jwt.secret, {
        algorithms: ['HS256'],
        ignoreExpiration: true,
      }) as AccessTokenPayload;

      userId = decoded.userId;
      beauticianId = decoded.beauticianId;
      sessionId = decoded.sid;

      if (decoded.jti) {
        const expMs = decoded.exp ? decoded.exp * 1000 : Date.now() + 15 * 60 * 1000;
        await prisma.revokedAccessToken.upsert({
          where: { jti: decoded.jti },
          create: {
            jti: decoded.jti,
            userId: decoded.userId || null,
            expiresAt: new Date(Math.max(expMs, Date.now() + 60_000)),
          },
          update: { revokedAt: now },
        });
        revoked = true;
      }
    } catch {
      // Ignore malformed/tampered access tokens; still attempt refresh-token revocation below
    }
  }

  if (params.refreshToken) {
    const tokenHash = hashOpaqueToken(params.refreshToken);
    const matched = await prisma.refreshToken.findUnique({
      where: { tokenHash },
      select: { id: true, userId: true, beauticianId: true, familyId: true },
    });
    if (matched) {
      userId = userId || matched.userId;
      beauticianId = beauticianId || matched.beauticianId;
      await prisma.refreshToken.updateMany({
        where: params.allDevices
          ? { userId: matched.userId, revokedAt: null }
          : { familyId: matched.familyId, revokedAt: null },
        data: { revokedAt: now },
      });
      revoked = true;
    }
  }

  if (params.allDevices && userId) {
    await prisma.refreshToken.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: now },
    });
    revoked = true;
  } else if (sessionId) {
    await prisma.refreshToken.updateMany({
      where: { id: sessionId, revokedAt: null },
      data: { revokedAt: now },
    });
    revoked = true;
  }

  return { revoked, beauticianId };
}

let cleanupTimerStarted = false;

export function startAuthTokenCleanupJob(): void {
  if (cleanupTimerStarted) return;
  cleanupTimerStarted = true;

  setInterval(async () => {
    const now = new Date();
    const staleRevokedCutoff = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    try {
      await Promise.allSettled([
        prisma.revokedAccessToken.deleteMany({ where: { expiresAt: { lt: now } } }),
        prisma.refreshToken.deleteMany({
          where: {
            OR: [{ expiresAt: { lt: now } }, { revokedAt: { lt: staleRevokedCutoff } }],
          },
        }),
      ]);
    } catch {
      // Non-fatal periodic cleanup
    }
  }, 30 * 60 * 1000).unref();
}

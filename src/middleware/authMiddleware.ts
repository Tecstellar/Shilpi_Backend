import { Request, Response, NextFunction } from 'express';
import { timingSafeEqual } from 'crypto';
import jwt from 'jsonwebtoken';
import { config } from '../config/index.js';
import { prisma } from '../lib/prisma.js';
import { isValidUuid } from '../lib/httpUtils.js';

export interface AuthenticatedUser {
  userId: string;
  beauticianId: string;
  phone: string;
  role: string;
  jti?: string;
  sid?: string;
  purpose?: string;
}

export interface AuthenticatedCustomer {
  customerId: string;
  phone: string;
  scope: 'customer';
  jti?: string;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthenticatedUser;
      beauticianId?: string;
      customer?: AuthenticatedCustomer;
    }
  }
}

const AUTH_CACHE_TTL_MS = 30_000;
const AUTH_CACHE_MAX_ENTRIES = 5_000;
const activeStudioCache = new Map<string, { expiresAt: number; status: string }>();

export function invalidateAuthStudioCache(beauticianId?: string): void {
  if (beauticianId) {
    activeStudioCache.delete(beauticianId);
  } else {
    activeStudioCache.clear();
  }
}

export const authenticateToken = async (req: Request, res: Response, next: NextFunction) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;

  if (!token) {
    res.status(401).json({
      success: false,
      error: { code: 'TOKEN_MISSING', message: 'Authentication token is required.' },
    });
    return;
  }

  try {
    const decoded = jwt.verify(token, config.jwt.secret, {
      algorithms: ['HS256'],
    }) as AuthenticatedUser;

    if (decoded?.purpose === 'payu_checkout' || !decoded?.beauticianId || !isValidUuid(decoded.beauticianId)) {
      res.status(401).json({
        success: false,
        error: { code: 'TOKEN_INVALID', message: 'Invalid authentication token payload.' },
      });
      return;
    }

    // Immediate cross-worker logout revocation check via indexed PK lookup
    if (decoded.jti) {
      const revoked = await prisma.revokedAccessToken.findUnique({
        where: { jti: decoded.jti },
        select: { jti: true },
      });
      if (revoked) {
        res.status(401).json({
          success: false,
          error: { code: 'TOKEN_REVOKED', message: 'Session has been logged out. Please sign in again.' },
        });
        return;
      }
    }

    const now = Date.now();
    const cached = activeStudioCache.get(decoded.beauticianId);
    let studioStatus: string | null = null;

    if (cached && cached.expiresAt > now) {
      studioStatus = cached.status;
    } else {
      if (cached) activeStudioCache.delete(decoded.beauticianId);
      const studio = await prisma.beautician.findUnique({
        where: { id: decoded.beauticianId },
        select: { id: true, status: true },
      });

      if (!studio) {
        res.status(401).json({
          success: false,
          error: { code: 'STUDIO_NOT_FOUND', message: 'Authenticated studio no longer exists. Please sign in again.' },
        });
        return;
      }

      if (activeStudioCache.size >= AUTH_CACHE_MAX_ENTRIES) {
        const oldestKey = activeStudioCache.keys().next().value;
        if (oldestKey) activeStudioCache.delete(oldestKey);
      }
      activeStudioCache.set(decoded.beauticianId, {
        expiresAt: now + AUTH_CACHE_TTL_MS,
        status: studio.status,
      });
      studioStatus = studio.status;
    }

    if (studioStatus === 'suspended') {
      res.status(403).json({
        success: false,
        error: { code: 'STUDIO_SUSPENDED', message: 'This studio account has been suspended. Please contact support.' },
      });
      return;
    }

    req.user = decoded;
    req.beauticianId = decoded.beauticianId;
    next();
  } catch {
    res.status(401).json({
      success: false,
      error: { code: 'TOKEN_INVALID', message: 'Invalid or expired authentication token.' },
    });
  }
};

/**
 * Authenticate an end-customer JWT issued by CustomerAuthController.
 */
export const authenticateCustomerToken = async (req: Request, res: Response, next: NextFunction) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;

  if (!token) {
    res.status(401).json({
      success: false,
      error: { code: 'TOKEN_MISSING', message: 'Customer authentication token is required.' },
    });
    return;
  }

  try {
    const decoded = jwt.verify(token, config.jwt.secret, {
      algorithms: ['HS256'],
    }) as AuthenticatedCustomer;

    if (decoded?.scope !== 'customer' || !decoded?.customerId || !isValidUuid(decoded.customerId)) {
      res.status(401).json({
        success: false,
        error: { code: 'TOKEN_INVALID', message: 'Invalid customer authentication token.' },
      });
      return;
    }

    if (decoded.jti) {
      const revoked = await prisma.revokedAccessToken.findUnique({
        where: { jti: decoded.jti },
        select: { jti: true },
      });
      if (revoked) {
        res.status(401).json({
          success: false,
          error: { code: 'TOKEN_REVOKED', message: 'Customer session has been logged out. Please sign in again.' },
        });
        return;
      }
    }

    const customer = await prisma.customerAccount.findUnique({
      where: { id: decoded.customerId },
      select: { id: true, phone: true },
    });

    if (!customer) {
      res.status(401).json({
        success: false,
        error: { code: 'CUSTOMER_NOT_FOUND', message: 'Customer account no longer exists.' },
      });
      return;
    }

    req.customer = {
      customerId: customer.id,
      phone: customer.phone,
      scope: 'customer',
      jti: decoded.jti,
    };
    next();
  } catch {
    res.status(401).json({
      success: false,
      error: { code: 'TOKEN_INVALID', message: 'Invalid or expired customer authentication token.' },
    });
  }
};

/**
 * Server-side administrative API key verification using constant-time comparison.
 */
export const authenticateAdmin = (req: Request, res: Response, next: NextFunction): void => {
  const configuredKey = config.adminApiKey;
  if (!configuredKey) {
    res.status(503).json({
      success: false,
      error: { code: 'ADMIN_AUTH_UNCONFIGURED', message: 'Admin API authentication is not configured.' },
    });
    return;
  }

  const providedKey = req.headers['x-admin-api-key'];
  if (typeof providedKey !== 'string' || !providedKey) {
    res.status(401).json({
      success: false,
      error: { code: 'ADMIN_UNAUTHORIZED', message: 'Administrative credentials required.' },
    });
    return;
  }

  const expectedBuf = Buffer.from(configuredKey, 'utf8');
  const providedBuf = Buffer.from(providedKey, 'utf8');
  if (expectedBuf.length !== providedBuf.length || !timingSafeEqual(expectedBuf, providedBuf)) {
    res.status(403).json({
      success: false,
      error: { code: 'ADMIN_FORBIDDEN', message: 'Invalid administrative credentials.' },
    });
    return;
  }

  next();
};

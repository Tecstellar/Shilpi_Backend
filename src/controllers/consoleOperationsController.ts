import crypto from 'crypto';
import { Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { clearAdminCache } from './adminController.js';
import { clearDiscoveryCache } from './discoveryController.js';
import { invalidateAuthStudioCache } from '../middleware/authMiddleware.js';
import { isValidUuid, parsePositiveInt } from '../lib/httpUtils.js';

function hashPasswordScrypt(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPasswordScrypt(password: string, storedHash: string): boolean {
  if (!storedHash || !storedHash.includes(':')) return false;
  const [salt, expectedHex] = storedHash.split(':');
  if (!salt || !expectedHex) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  return derived.length === expectedBuf.length && crypto.timingSafeEqual(derived, expectedBuf);
}

const createConsoleUserSchema = z.object({
  name: z.string().trim().min(2).max(120),
  email: z.string().trim().email().max(150),
  password: z.string().min(6).max(128),
  role: z.enum(['Super Admin', 'Admin', 'Staff']).default('Staff'),
  accessLevel: z.enum(['Full Access', 'Partial Access', 'Restricted Access']).default('Full Access'),
  permissions: z.array(z.string().max(80)).default([]),
});

const resetPasswordSchema = z.object({
  email: z.string().trim().email().max(150),
  currentPassword: z.string().min(1).max(128),
  newPassword: z.string().min(6).max(128),
  actorEmail: z.string().trim().email().optional(),
});

const adSpendUpsertSchema = z.object({
  dateIso: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  amountSpent: z.number().int().min(0).max(100_000_000),
  notes: z.string().max(500).optional().nullable(),
  updatedBy: z.string().max(150).optional().nullable(),
});

const createCallLogSchema = z.object({
  beauticianId: z.string().uuid().optional().nullable(),
  shopName: z.string().trim().min(1).max(150),
  shopPhone: z.string().trim().min(1).max(20),
  employeeEmail: z.string().trim().email().max(150),
  employeeName: z.string().trim().min(1).max(120),
  callStatus: z.enum(['Answered', 'No Answer', 'Not Reachable']),
  responseType: z.enum(['Positive', 'Negative', 'Neutral']).optional().nullable(),
  howHeard: z.string().max(120).optional().nullable(),
  demoStatus: z.string().max(60).optional().nullable(),
  serviceDoing: z.string().max(180).optional().nullable(),
  feedback: z.string().max(1000).optional().nullable(),
  notes: z.string().max(2000).optional().nullable(),
  durationSeconds: z.number().int().min(0).max(86400).default(0),
  responseDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  followUpDate: z.string().max(20).optional().nullable(),
});

const subscriptionUpgradeSchema = z.object({
  plan: z.string().trim().min(1).max(120),
  duration: z.string().trim().min(1).max(80),
  finalAmountINR: z.number().min(0).max(10_000_000),
  subStart: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  subEnd: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  adminNote: z.string().max(500).optional().nullable(),
  paymentType: z.string().max(80).optional().nullable(),
  paymentStatus: z.string().max(80).optional().nullable(),
});

const updateShopProfileSchema = z.object({
  businessName: z.string().trim().min(1).max(150).optional(),
  ownerName: z.string().trim().min(1).max(100).optional(),
  phone: z.string().trim().min(6).max(20).optional(),
  city: z.string().trim().max(50).optional().nullable(),
  plan: z.enum(['Free Plan', 'Pro Plan']).optional(),
});

export class ConsoleOperationsController {
  // GET /api/v1/admin/console-users
  static async listConsoleUsers(_req: Request, res: Response): Promise<void> {
    try {
      const users = await prisma.adminConsoleUser.findMany({
        orderBy: { createdAt: 'asc' },
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
          accessLevel: true,
          permissions: true,
          isActive: true,
          lastLoginAt: true,
          createdAt: true,
        },
      });
      res.status(200).json({ success: true, count: users.length, data: users });
    } catch (error) {
      console.error('listConsoleUsers error:', error);
      res.status(500).json({ success: false, message: 'Failed to list console users' });
    }
  }

  // POST /api/v1/admin/console-users
  static async createConsoleUser(req: Request, res: Response): Promise<void> {
    try {
      const parsed = createConsoleUserSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ success: false, message: 'Valid name, email, and 6+ char password are required.' });
        return;
      }

      const normalizedEmail = parsed.data.email.toLowerCase();
      const existing = await prisma.adminConsoleUser.findUnique({ where: { email: normalizedEmail } });
      if (existing) {
        res.status(409).json({ success: false, message: 'An account with this email already exists.' });
        return;
      }

      const created = await prisma.adminConsoleUser.create({
        data: {
          name: parsed.data.name,
          email: normalizedEmail,
          passwordHash: hashPasswordScrypt(parsed.data.password),
          role: parsed.data.role,
          accessLevel: parsed.data.accessLevel,
          permissions: parsed.data.permissions,
          isActive: true,
        },
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
          accessLevel: true,
          permissions: true,
          isActive: true,
          createdAt: true,
        },
      });

      res.status(201).json({ success: true, data: created });
    } catch (error) {
      console.error('createConsoleUser error:', error);
      res.status(500).json({ success: false, message: 'Failed to create console user account' });
    }
  }

  // POST /api/v1/admin/console-auth/verify
  static async verifyConsoleLogin(req: Request, res: Response): Promise<void> {
    try {
      const email = String(req.body?.email || '').trim().toLowerCase();
      const password = String(req.body?.password || '');
      if (!email || !password) {
        res.status(400).json({ success: false, message: 'Email and password are required.' });
        return;
      }

      const user = await prisma.adminConsoleUser.findUnique({ where: { email } });
      if (!user) {
        res.status(404).json({ success: false, code: 'USER_NOT_IN_DB', message: 'Account not found in database.' });
        return;
      }
      if (!user.isActive) {
        res.status(403).json({ success: false, message: 'This console account is deactivated.' });
        return;
      }
      if (!verifyPasswordScrypt(password, user.passwordHash)) {
        res.status(401).json({ success: false, message: 'Invalid email or password.' });
        return;
      }

      await prisma.adminConsoleUser.update({
        where: { id: user.id },
        data: { lastLoginAt: new Date() },
      });

      res.status(200).json({
        success: true,
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          role: user.role,
          accessLevel: user.accessLevel,
          permissions: user.permissions,
        },
      });
    } catch (error) {
      console.error('verifyConsoleLogin error:', error);
      res.status(500).json({ success: false, message: 'Failed to verify credentials' });
    }
  }

  // POST /api/v1/admin/console-users/reset-password
  static async resetConsolePassword(req: Request, res: Response): Promise<void> {
    try {
      const parsed = resetPasswordSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ success: false, message: 'Valid target email, current password, and 6+ char new password required.' });
        return;
      }

      const targetEmail = parsed.data.email.toLowerCase();
      const actorEmail = (parsed.data.actorEmail || targetEmail).toLowerCase();
      const existingTarget = await prisma.adminConsoleUser.findUnique({ where: { email: targetEmail } });

      // Verify strictly against database hashes or server-configured bootstrap hash (never trust client-sent hashes)
      let authorized = false;
      if (existingTarget && verifyPasswordScrypt(parsed.data.currentPassword, existingTarget.passwordHash)) {
        authorized = true;
      } else if (actorEmail !== targetEmail) {
        const actorUser = await prisma.adminConsoleUser.findUnique({ where: { email: actorEmail } });
        if (
          actorUser &&
          actorUser.isActive &&
          ['Super Admin', 'Admin'].includes(actorUser.role) &&
          verifyPasswordScrypt(parsed.data.currentPassword, actorUser.passwordHash)
        ) {
          authorized = true;
        }
      }
      const envBootstrapHash = process.env.ADMIN_SUPER_PASSWORD_HASH;
      if (!authorized && envBootstrapHash && verifyPasswordScrypt(parsed.data.currentPassword, envBootstrapHash)) {
        authorized = true;
      }

      if (!authorized) {
        res.status(401).json({ success: false, message: 'Current password is incorrect.' });
        return;
      }

      const newHash = hashPasswordScrypt(parsed.data.newPassword);
      if (existingTarget) {
        await prisma.adminConsoleUser.update({
          where: { email: targetEmail },
          data: { passwordHash: newHash },
        });
      } else {
        // Persist Super Admin account into DB if password was reset from env default
        await prisma.adminConsoleUser.create({
          data: {
            name: 'Super Admin',
            email: targetEmail,
            passwordHash: newHash,
            role: 'Super Admin',
            accessLevel: 'Full Access',
            permissions: [],
            isActive: true,
          },
        });
      }

      res.status(200).json({ success: true, message: `Password updated permanently for ${targetEmail}.` });
    } catch (error) {
      console.error('resetConsolePassword error:', error);
      res.status(500).json({ success: false, message: 'Failed to update password' });
    }
  }

  // GET /api/v1/admin/ad-spend
  static async listAdSpend(req: Request, res: Response): Promise<void> {
    try {
      const take = parsePositiveInt(req.query.limit, 365, 1, 1000);
      const rows = await prisma.adSpendLog.findMany({
        orderBy: { dateIso: 'desc' },
        take,
      });
      res.status(200).json({ success: true, count: rows.length, data: rows });
    } catch (error) {
      console.error('listAdSpend error:', error);
      res.status(500).json({ success: false, message: 'Failed to fetch ad spend logs' });
    }
  }

  // PUT /api/v1/admin/ad-spend
  static async upsertAdSpend(req: Request, res: Response): Promise<void> {
    try {
      const parsed = adSpendUpsertSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ success: false, message: 'Valid YYYY-MM-DD date and non-negative amount required.' });
        return;
      }
      const { dateIso, amountSpent, notes, updatedBy } = parsed.data;
      const saved = await prisma.adSpendLog.upsert({
        where: { dateIso },
        update: {
          amountSpentInr: amountSpent,
          notes: notes ?? undefined,
          updatedBy: updatedBy ?? undefined,
        },
        create: {
          dateIso,
          amountSpentInr: amountSpent,
          notes: notes || null,
          updatedBy: updatedBy || null,
        },
      });
      res.status(200).json({ success: true, data: saved });
    } catch (error) {
      console.error('upsertAdSpend error:', error);
      res.status(500).json({ success: false, message: 'Failed to store daily ad spend' });
    }
  }

  // GET /api/v1/admin/call-logs
  static async listCallLogs(req: Request, res: Response): Promise<void> {
    try {
      const beauticianId = req.query.beauticianId ? String(req.query.beauticianId).trim() : undefined;
      if (beauticianId && !isValidUuid(beauticianId)) {
        res.status(400).json({ success: false, message: 'Invalid beauticianId query parameter' });
        return;
      }
      const take = parsePositiveInt(req.query.limit, 500, 1, 500);
      const rows = await prisma.merchantCallLog.findMany({
        where: beauticianId ? { beauticianId } : undefined,
        orderBy: { createdAt: 'desc' },
        take,
      });
      res.status(200).json({ success: true, count: rows.length, data: rows });
    } catch (error) {
      console.error('listCallLogs error:', error);
      res.status(500).json({ success: false, message: 'Failed to load call logs' });
    }
  }

  // POST /api/v1/admin/call-logs
  static async createCallLog(req: Request, res: Response): Promise<void> {
    try {
      const parsed = createCallLogSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ success: false, message: 'Invalid call log payload' });
        return;
      }
      const d = parsed.data;
      const created = await prisma.merchantCallLog.create({
        data: {
          beauticianId: d.beauticianId || null,
          shopName: d.shopName,
          shopPhone: d.shopPhone,
          employeeEmail: d.employeeEmail.toLowerCase(),
          employeeName: d.employeeName,
          callStatus: d.callStatus,
          responseType: d.responseType || null,
          howHeard: d.howHeard || null,
          demoStatus: d.demoStatus || null,
          serviceDoing: d.serviceDoing || null,
          feedback: d.feedback || null,
          notes: d.notes || null,
          durationSeconds: d.durationSeconds,
          responseDate: d.responseDate,
          followUpDate: d.followUpDate || null,
        },
      });
      res.status(201).json({ success: true, data: created });
    } catch (error) {
      console.error('createCallLog error:', error);
      res.status(500).json({ success: false, message: 'Failed to save call log' });
    }
  }

  // PATCH /api/v1/admin/shops/:id/subscription
  static async upgradeShopSubscription(req: Request, res: Response): Promise<void> {
    try {
      const beauticianId = String(req.params.id || '').trim();
      const parsed = subscriptionUpgradeSchema.safeParse(req.body);
      if (!parsed.success || !isValidUuid(beauticianId)) {
        res.status(400).json({ success: false, message: 'Invalid subscription upgrade payload' });
        return;
      }
      const d = parsed.data;
      const isFree = d.plan.toLowerCase().includes('free');
      const isAnnual = d.duration.toLowerCase().includes('year') || d.plan.toLowerCase().includes('annual');
      const tier = isFree ? 'free' : d.plan.toLowerCase().includes('elite') ? 'enterprise' : isAnnual ? 'pro_annual' : 'pro_monthly';

      const sub = await prisma.subscription.upsert({
        where: { beauticianId },
        update: {
          tier,
          status: 'active',
          currentPeriodStart: new Date(`${d.subStart}T00:00:00Z`),
          currentPeriodEnd: new Date(`${d.subEnd}T23:59:59Z`),
          clientLimit: isFree ? 20 : 5000,
          galleryLimit: isFree ? 10 : 2000,
        },
        create: {
          beauticianId,
          tier,
          status: 'active',
          currentPeriodStart: new Date(`${d.subStart}T00:00:00Z`),
          currentPeriodEnd: new Date(`${d.subEnd}T23:59:59Z`),
          clientLimit: isFree ? 20 : 5000,
          galleryLimit: isFree ? 10 : 2000,
        },
      });

      clearAdminCache();
      clearDiscoveryCache();
      res.status(200).json({ success: true, data: sub });
    } catch (error) {
      console.error('upgradeShopSubscription error:', error);
      res.status(500).json({ success: false, message: 'Failed to upgrade shop subscription' });
    }
  }

  // PATCH /api/v1/admin/shops/:id
  static async updateShopProfile(req: Request, res: Response): Promise<void> {
    try {
      const beauticianId = String(req.params.id || '').trim();
      const parsed = updateShopProfileSchema.safeParse(req.body);
      if (!parsed.success || !isValidUuid(beauticianId)) {
        res.status(400).json({ success: false, message: 'Invalid studio update payload.' });
        return;
      }

      const d = parsed.data;
      const existing = await prisma.beautician.findUnique({ where: { id: beauticianId } });
      if (!existing) {
        res.status(404).json({ success: false, message: 'Studio account not found.' });
        return;
      }

      const updated = await prisma.$transaction(async (tx) => {
        const shop = await tx.beautician.update({
          where: { id: beauticianId },
          data: {
            ...(d.businessName !== undefined ? { businessName: d.businessName } : {}),
            ...(d.ownerName !== undefined ? { ownerName: d.ownerName } : {}),
            ...(d.phone !== undefined ? { phone: d.phone } : {}),
            ...(d.city !== undefined ? { city: d.city || null } : {}),
          },
        });

        if (d.plan) {
          const isPro = d.plan === 'Pro Plan';
          const now = new Date();
          const nextYear = new Date(now);
          nextYear.setFullYear(nextYear.getFullYear() + 1);
          await tx.subscription.upsert({
            where: { beauticianId },
            update: {
              tier: isPro ? 'pro_annual' : 'free',
              status: 'active',
              clientLimit: isPro ? 5000 : 20,
              galleryLimit: isPro ? 2000 : 10,
            },
            create: {
              beauticianId,
              tier: isPro ? 'pro_annual' : 'free',
              status: 'active',
              currentPeriodStart: now,
              currentPeriodEnd: nextYear,
              clientLimit: isPro ? 5000 : 20,
              galleryLimit: isPro ? 2000 : 10,
            },
          });
        }

        return shop;
      });

      invalidateAuthStudioCache(beauticianId);
      clearDiscoveryCache();
      clearAdminCache();
      res.status(200).json({ success: true, data: updated });
    } catch (error: any) {
      console.error('updateShopProfile error:', error);
      const msg = error?.code === 'P2002' ? 'Phone number already belongs to another studio.' : 'Failed to update studio account.';
      res.status(500).json({ success: false, message: msg });
    }
  }

  // DELETE /api/v1/admin/shops/:id
  static async deleteShopAccount(req: Request, res: Response): Promise<void> {
    try {
      const beauticianId = String(req.params.id || '').trim();
      if (!isValidUuid(beauticianId)) {
        res.status(400).json({ success: false, message: 'Invalid studio ID.' });
        return;
      }

      const existing = await prisma.beautician.findUnique({
        where: { id: beauticianId },
        include: {
          subscription: true,
          _count: { select: { bookings: true, clients: true } },
        },
      });

      if (!existing) {
        res.status(404).json({ success: false, message: 'Studio account not found.' });
        return;
      }

      await prisma.$transaction(async (tx) => {
        await tx.accountDeletionLog.create({
          data: {
            beauticianId: existing.id,
            businessName: existing.businessName,
            ownerName: existing.ownerName,
            phone: existing.phone,
            city: existing.city,
            state: existing.state,
            planTier: existing.subscription?.tier || 'free',
            totalOrders: existing._count.bookings,
            totalClients: existing._count.clients,
            deletedBy: 'Admin (Super Admin)',
            reason: 'Deleted from Admin Operations Console User Details',
            signedUpAt: existing.createdAt,
          },
        });

        // Clear bookings first because Booking -> Client has onDelete: Restrict
        await tx.booking.deleteMany({ where: { beauticianId } });
        await tx.notification.deleteMany({ where: { beauticianId } });
        await tx.beautician.delete({ where: { id: beauticianId } });
      });

      invalidateAuthStudioCache(beauticianId);
      clearDiscoveryCache();
      clearAdminCache();
      res.status(200).json({ success: true, message: `Deleted ${existing.businessName} from database.` });
    } catch (error) {
      console.error('deleteShopAccount error:', error);
      res.status(500).json({ success: false, message: 'Failed to delete studio account.' });
    }
  }
}

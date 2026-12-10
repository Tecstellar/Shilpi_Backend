import { Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { config } from '../config/index.js';
import { OtpService } from '../services/otpService.js';
import { logger } from '../lib/logger.js';
import { FREE_PLAN_LIMITS, SubscriptionService } from '../services/subscriptionService.js';
import { getClientIp } from '../lib/httpUtils.js';
import { invalidateAuthStudioCache } from '../middleware/authMiddleware.js';
import { issueSessionTokens, revokeSession, rotateRefreshToken } from '../lib/tokenService.js';
import { clearDiscoveryCache } from './discoveryController.js';
import { clearAdminCache } from './adminController.js';
import { TenDigitPhoneSchema } from '../lib/phoneUtils.js';

const SendOtpSchema = z.object({
  phone: TenDigitPhoneSchema,
});

const VerifyOtpSchema = z.object({
  phone: TenDigitPhoneSchema,
  otp: z.string().length(6, 'Please enter the 6-digit verification code.'),
});

const RegisterSchema = z.object({
  phone: TenDigitPhoneSchema,
  ownerName: z.string().min(2).max(100),
  businessName: z.string().min(2).max(150),
  businessTypes: z.array(z.string()).optional().default([]),
  address: z.string().optional(),
  city: z.string().optional(),
  pincode: z.string().optional(),
  experienceYears: z.coerce.number().int().min(0).max(60).optional().nullable(),
  latitude: z.coerce.number().min(-90).max(90).optional().nullable(),
  longitude: z.coerce.number().min(-180).max(180).optional().nullable(),
  logoUri: z.string().optional(),
  activeTheme: z.enum(['signature', 'mehendi', 'kumkum', 'indigo']).default('signature'),
  themeMode: z.enum(['dark', 'light']).default('dark'),
  packages: z
    .array(
      z.object({
        name: z.string(),
        price: z.union([z.number(), z.string()]),
        serviceType: z.string().optional(),
      })
    )
    .optional(),
});

const UpdateMeSchema = z.object({
  ownerName: z.string().trim().min(2).max(100).optional(),
  businessName: z.string().trim().min(2).max(150).optional(),
  businessTypes: z.array(z.string().trim().min(1).max(60)).max(15).optional(),
  city: z.string().trim().max(50).optional().nullable(),
  address: z.string().trim().max(500).optional().nullable(),
  pincode: z.string().trim().max(10).optional().nullable(),
  experienceYears: z.coerce.number().int().min(0).max(60).optional().nullable(),
  latitude: z.coerce.number().min(-90).max(90).optional().nullable(),
  longitude: z.coerce.number().min(-180).max(180).optional().nullable(),
  phone: TenDigitPhoneSchema.optional(),
  logoUri: z.string().max(5_000_000).optional().nullable(),
  activeTheme: z.enum(['signature', 'mehendi', 'kumkum', 'indigo']).optional(),
  themeMode: z.enum(['dark', 'light']).optional(),
});

const RefreshTokenSchema = z.object({
  refreshToken: z.string().trim().min(20, 'Valid refreshToken is required.'),
});

const LogoutSchema = z.object({
  refreshToken: z.string().trim().min(1).optional(),
  allDevices: z.boolean().optional(),
});

export class AuthController {
  static async sendOtp(req: Request, res: Response): Promise<void> {
    try {
      const parsed = SendOtpSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          error: {
            message: parsed.error.issues[0]?.message || 'Please enter a valid 10-digit mobile number.',
            details: parsed.error.format(),
          },
        });
        return;
      }

      const clientIp = getClientIp(req);
      const result = await OtpService.sendOtp(parsed.data.phone, clientIp);
      if (!result.success) {
        res.status(429).json({ success: false, error: { message: result.message, waitSeconds: result.waitSeconds } });
        return;
      }

      res.status(200).json({ success: true, message: result.message, waitSeconds: result.waitSeconds });
    } catch (error) {
      logger.error({ error }, 'Send OTP failed');
      res.status(500).json({ success: false, error: { message: 'Internal server error' } });
    }
  }

  static async verifyOtp(req: Request, res: Response): Promise<void> {
    try {
      const parsed = VerifyOtpSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          error: {
            message: parsed.error.issues[0]?.message || 'Please enter a valid 10-digit mobile number.',
            details: parsed.error.format(),
          },
        });
        return;
      }

      const { phone, otp } = parsed.data;
      const verifyResult = await OtpService.verifyOtp(phone, otp);

      if (!verifyResult.success) {
        res.status(400).json({ success: false, error: { message: verifyResult.message } });
        return;
      }

      // Check if user exists in database
      const existingUser = await prisma.user.findUnique({
        where: { phone },
        include: {
          beautician: {
            include: { subscription: true },
          },
        },
      });

      if (!existingUser) {
        // Fresh registration required
        res.status(200).json({
          success: true,
          isNewUser: true,
          message: 'Phone verified. Please complete registration.',
          phone,
        });
        return;
      }

      if (existingUser.beautician?.status === 'suspended') {
        res.status(403).json({
          success: false,
          error: {
            code: 'STUDIO_SUSPENDED',
            message: 'This studio account has been suspended. Please contact support.',
          },
        });
        return;
      }

      // Issue short-lived access JWT + rotating refresh token
      const sessionTokens = await issueSessionTokens({
        userId: existingUser.id,
        beauticianId: existingUser.beauticianId,
        phone: existingUser.phone,
        role: existingUser.role,
        terminal: 'app',
      });

      // Update last login and delete consumed OTP record immediately (single-use enforcement)
      await Promise.all([
        prisma.user.update({
          where: { id: existingUser.id },
          data: { lastLoginAt: new Date() },
        }),
        prisma.otpVerification.deleteMany({ where: { phone } }),
      ]);

      res.status(200).json({
        success: true,
        isNewUser: false,
        token: sessionTokens.accessToken,
        accessToken: sessionTokens.accessToken,
        refreshToken: sessionTokens.refreshToken,
        expiresInSeconds: sessionTokens.expiresInSeconds,
        user: {
          id: existingUser.id,
          phone: existingUser.phone,
          role: existingUser.role,
        },
        beautician: existingUser.beautician,
      });
    } catch (error) {
      logger.error({ error }, 'Verify OTP failed');
      res.status(500).json({ success: false, error: { message: 'Internal server error' } });
    }
  }

  static async register(req: Request, res: Response): Promise<void> {
    try {
      const parsed = RegisterSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          error: {
            message: parsed.error.issues[0]?.message || 'Invalid registration details.',
            details: parsed.error.format(),
          },
        });
        return;
      }

      const {
        phone,
        ownerName,
        businessName,
        businessTypes,
        address,
        city,
        pincode,
        experienceYears,
        latitude,
        longitude,
        logoUri,
        activeTheme,
        themeMode,
        packages,
      } = parsed.data;

      // Verify that phone was actually verified via OTP within the last 30 minutes (demo allowed only when enabled)
      const digitsOnly = phone.replace(/\D/g, '');
      const isDemo =
        config.sms.enableDemoAccount &&
        (digitsOnly === '8888888888' || digitsOnly === '918888888888');

      if (!isDemo) {
        const thirtyMinutesAgo = new Date(Date.now() - 30 * 60 * 1000);
        const verifiedOtp = await prisma.otpVerification.findFirst({
          where: {
            phone,
            isVerified: true,
            createdAt: { gte: thirtyMinutesAgo },
          },
          orderBy: { createdAt: 'desc' },
        });
        if (!verifiedOtp) {
          res.status(403).json({
            success: false,
            error: { message: 'Phone verification expired or missing. Please verify your OTP first.' },
          });
          return;
        }
      }

      const defaultServices = [
        { name: 'Bridal HD Makeup & Hair', pricePaise: BigInt(1500000), serviceType: 'bridal' as const },
        { name: 'Bridal Airbrush Makeup', pricePaise: BigInt(1800000), serviceType: 'bridal' as const },
        { name: 'Reception & Sangeet Glam', pricePaise: BigInt(1000000), serviceType: 'makeup' as const },
        { name: 'Engagement & Muhurtham Look', pricePaise: BigInt(850000), serviceType: 'makeup' as const },
        { name: 'Guest / Party Makeup', pricePaise: BigInt(350000), serviceType: 'makeup' as const },
      ];

      const packageRowsNoBeautician =
        packages && packages.length > 0
          ? packages.map((pkg) => {
              const priceNum =
                typeof pkg.price === 'string'
                  ? parseFloat(pkg.price.replace(/[^0-9.]/g, '')) || 0
                  : pkg.price;
              return {
                name: pkg.name,
                serviceType: (pkg.serviceType as any) || 'bridal',
                pricePaise: BigInt(Math.round(priceNum * 100)),
                durationMinutes: 60,
                isActive: true,
              };
            })
          : defaultServices.map((svc) => ({
              name: svc.name,
              serviceType: svc.serviceType,
              pricePaise: svc.pricePaise,
              durationMinutes: 60,
              isActive: true,
            }));

      const now = new Date();
      const nextMonth = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);

      const existingShop = await prisma.beautician.findUnique({
        where: { phone },
        include: {
          users: { where: { phone }, take: 1 },
          _count: { select: { servicePackages: true } },
        },
      });

      let result: { beautician: any; user: any };

      if (!existingShop) {
        const created = await prisma.beautician.create({
          data: {
            phone,
            ownerName,
            businessName,
            businessTypes: businessTypes || [],
            address: address || null,
            city: city || null,
            pincode: pincode || null,
            experienceYears: typeof experienceYears === 'number' ? experienceYears : null,
            latitude: typeof latitude === 'number' ? latitude : null,
            longitude: typeof longitude === 'number' ? longitude : null,
            profilePhotoUrl: logoUri || null,
            activeTheme: activeTheme || 'signature',
            themeMode: themeMode || 'dark',
            status: 'active',
            users: {
              create: {
                phone,
                role: 'owner',
                lastLoginAt: now,
              },
            },
            subscription: {
              create: {
                tier: 'free',
                status: 'active',
                currentPeriodStart: now,
                currentPeriodEnd: nextMonth,
                clientLimit: FREE_PLAN_LIMITS.clients,
                galleryLimit: FREE_PLAN_LIMITS.gallery,
              },
            },
            ...(packageRowsNoBeautician.length > 0
              ? { servicePackages: { createMany: { data: packageRowsNoBeautician } } }
              : {}),
          },
          include: {
            users: { where: { phone }, take: 1 },
          },
        });
        result = { beautician: created, user: created.users[0] };
      } else {
        result = await prisma.$transaction(async (tx) => {
          const beautician = await tx.beautician.update({
            where: { phone },
            data: {
              ownerName,
              businessName,
              businessTypes: businessTypes || [],
              address: address || null,
              city: city || null,
              pincode: pincode || null,
              ...(experienceYears !== undefined ? { experienceYears } : {}),
              ...(latitude !== undefined ? { latitude } : {}),
              ...(longitude !== undefined ? { longitude } : {}),
              profilePhotoUrl: logoUri || null,
              activeTheme: activeTheme || 'signature',
              themeMode: themeMode || 'dark',
            },
          });

          const user = await tx.user.upsert({
            where: { phone },
            update: {
              beauticianId: beautician.id,
              lastLoginAt: now,
            },
            create: {
              beauticianId: beautician.id,
              phone,
              role: 'owner',
              lastLoginAt: now,
            },
          });

          await tx.subscription.upsert({
            where: { beauticianId: beautician.id },
            update: { status: 'active' },
            create: {
              beauticianId: beautician.id,
              tier: 'free',
              status: 'active',
              currentPeriodStart: now,
              currentPeriodEnd: nextMonth,
              clientLimit: FREE_PLAN_LIMITS.clients,
              galleryLimit: FREE_PLAN_LIMITS.gallery,
            },
          });

          if (existingShop._count.servicePackages === 0 && packageRowsNoBeautician.length > 0) {
            await tx.servicePackage.createMany({
              data: packageRowsNoBeautician.map((row) => ({
                ...row,
                beauticianId: beautician.id,
              })),
            });
          }

          return { beautician, user };
        }, { maxWait: 10000, timeout: 30000 });
      }

      // Cleanup verified OTP asynchronously without blocking client response
      void prisma.otpVerification.deleteMany({ where: { phone } }).catch(() => {});
      clearDiscoveryCache();
      clearAdminCache();
      invalidateAuthStudioCache(result.beautician.id);

      const sessionTokens = await issueSessionTokens({
        userId: result.user.id,
        beauticianId: result.beautician.id,
        phone: result.user.phone,
        role: result.user.role,
        terminal: 'app',
      });

      res.status(201).json({
        success: true,
        token: sessionTokens.accessToken,
        accessToken: sessionTokens.accessToken,
        refreshToken: sessionTokens.refreshToken,
        expiresInSeconds: sessionTokens.expiresInSeconds,
        user: {
          id: result.user.id,
          phone: result.user.phone,
          role: result.user.role,
        },
        beautician: result.beautician,
      });
    } catch (error: any) {
      logger.error({ error }, 'Registration failed');
      if (error.code === 'P2002') {
        res.status(409).json({ success: false, error: { message: 'An account with this phone already exists.' } });
        return;
      }
      res.status(500).json({ success: false, error: { message: 'Internal server error' } });
    }
  }

  /**
   * GET /api/v1/auth/me
   * Return the authenticated user's studio profile and active service packages
   */
  static async me(req: Request, res: Response): Promise<void> {
    try {
      const beauticianId = req.beauticianId!;
      const [beautician, packages, user, subscriptionSummary] = await Promise.all([
        prisma.beautician.findUnique({
          where: { id: beauticianId },
          include: { subscription: true },
        }),
        prisma.servicePackage.findMany({
          where: { beauticianId, isActive: true },
          orderBy: [{ serviceType: 'asc' }, { name: 'asc' }],
        }),
        req.user?.userId
          ? prisma.user.findUnique({
              where: { id: req.user.userId },
              select: { id: true, phone: true, role: true },
            })
          : Promise.resolve(null),
        SubscriptionService.getStudioSummary(beauticianId),
      ]);

      if (!beautician) {
        res.status(404).json({ success: false, error: { message: 'Studio not found' } });
        return;
      }

      res.status(200).json({
        success: true,
        user,
        beautician,
        subscriptionSummary,
        packages: packages.map((p) => ({
          ...p,
          pricePaise: Number(p.pricePaise),
        })),
      });
    } catch (error) {
      logger.error({ error }, 'Fetch /auth/me failed');
      res.status(500).json({ success: false, error: { message: 'Internal server error' } });
    }
  }

  /**
   * PATCH /api/v1/auth/me
   * Update the authenticated user's studio profile with strict schema validation
   */
  static async updateMe(req: Request, res: Response): Promise<void> {
    try {
      const beauticianId = req.beauticianId!;
      const parsed = UpdateMeSchema.safeParse(req.body || {});
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          error: {
            message: parsed.error.issues[0]?.message || 'Invalid profile update payload.',
            details: parsed.error.format(),
          },
        });
        return;
      }

      const d = parsed.data;
      const updated = await prisma.$transaction(async (tx) => {
        const shop = await tx.beautician.update({
          where: { id: beauticianId },
          data: {
            ...(d.ownerName !== undefined ? { ownerName: d.ownerName } : {}),
            ...(d.businessName !== undefined ? { businessName: d.businessName } : {}),
            ...(d.businessTypes !== undefined ? { businessTypes: d.businessTypes } : {}),
            ...(d.city !== undefined ? { city: d.city || null } : {}),
            ...(d.address !== undefined ? { address: d.address || null } : {}),
            ...(d.pincode !== undefined ? { pincode: d.pincode || null } : {}),
            ...(d.experienceYears !== undefined ? { experienceYears: d.experienceYears } : {}),
            ...(d.latitude !== undefined ? { latitude: d.latitude } : {}),
            ...(d.longitude !== undefined ? { longitude: d.longitude } : {}),
            ...(d.phone !== undefined ? { phone: d.phone } : {}),
            ...(d.logoUri !== undefined ? { profilePhotoUrl: d.logoUri || null } : {}),
            ...(d.activeTheme !== undefined ? { activeTheme: d.activeTheme } : {}),
            ...(d.themeMode !== undefined ? { themeMode: d.themeMode } : {}),
          },
        });

        if (d.phone !== undefined && req.user?.userId) {
          await tx.user.updateMany({
            where: { id: req.user.userId, beauticianId },
            data: { phone: d.phone },
          });
        }

        return shop;
      });

      invalidateAuthStudioCache(beauticianId);
      clearDiscoveryCache();
      clearAdminCache();

      res.status(200).json({ success: true, beautician: updated });
    } catch (error: any) {
      logger.error({ error }, 'Update beautician profile failed');
      if (error?.code === 'P2002') {
        res.status(409).json({
          success: false,
          error: { message: 'This phone number is already linked to another studio.' },
        });
        return;
      }
      res.status(500).json({ success: false, error: { message: 'Failed to update profile' } });
    }
  }

  /**
   * DELETE /api/v1/auth/account
   * Permanently delete the authenticated user's beautician studio and account
   */
  static async deleteAccount(req: Request, res: Response): Promise<void> {
    try {
      const beauticianId = req.beauticianId!;
      const userId = req.user?.userId;
      const { reason, feedback } = req.body || {};

      logger.warn({ beauticianId, userId, reason, feedback }, 'User requested permanent account deletion');

      const beautician = await prisma.beautician.findUnique({
        where: { id: beauticianId },
        select: {
          id: true,
          phone: true,
          businessName: true,
          ownerName: true,
          city: true,
          state: true,
          createdAt: true,
          subscription: { select: { tier: true } },
          _count: { select: { bookings: true, clients: true } },
        },
      });

      // Native atomic cascade deletion with 30s timeout safety
      await prisma.$transaction(
        async (tx) => {
          if (beautician) {
            await tx.accountDeletionLog.create({
              data: {
                beauticianId: beautician.id,
                businessName: beautician.businessName,
                ownerName: beautician.ownerName,
                phone: beautician.phone,
                city: beautician.city || null,
                state: beautician.state || null,
                planTier: beautician.subscription?.tier || 'free',
                totalOrders: beautician._count.bookings,
                totalClients: beautician._count.clients,
                deletedBy: 'Self (App Settings)',
                reason: reason ? String(reason).slice(0, 500) : null,
                feedback: feedback ? String(feedback).slice(0, 1000) : null,
                signedUpAt: beautician.createdAt,
              },
            });
          }
          // Clean up child relations and cascade delete the beautician studio
          await tx.bookingItem.deleteMany({ where: { booking: { beauticianId } } });
          await tx.payment.deleteMany({ where: { booking: { beauticianId } } });
          await tx.booking.deleteMany({ where: { beauticianId } });
          await tx.client.deleteMany({ where: { beauticianId } });
          await tx.expense.deleteMany({ where: { beauticianId } });
          await tx.galleryPhoto.deleteMany({ where: { beauticianId } });
          await tx.reminder.deleteMany({ where: { beauticianId } });
          await tx.servicePackage.deleteMany({ where: { beauticianId } });
          await tx.notification.deleteMany({ where: { beauticianId } });
          await tx.deviceToken.deleteMany({ where: { beauticianId } });
          await tx.auditLog.deleteMany({ where: { beauticianId } });
          await tx.subscription.deleteMany({ where: { beauticianId } });
          await tx.refreshToken.deleteMany({ where: { beauticianId } });
          if (userId) {
            await tx.user.deleteMany({ where: { id: userId } });
          }
          if (beautician?.phone) {
            await tx.user.deleteMany({ where: { phone: beautician.phone } });
            await tx.otpVerification.deleteMany({ where: { phone: beautician.phone } });
          }
          await tx.beautician.deleteMany({ where: { id: beauticianId } });
        },
        { timeout: 30000, maxWait: 10000 }
      );

      invalidateAuthStudioCache(beauticianId);
      clearDiscoveryCache();
      clearAdminCache();

      res.status(200).json({
        success: true,
        message: 'Your account and all associated studio data have been permanently removed.',
      });
    } catch (error) {
      logger.error({ error }, 'Account deletion failed');
      res.status(500).json({ success: false, error: { message: 'Failed to delete account' } });
    }
  }

  /**
   * POST /api/v1/auth/refresh
   * Rotate a valid refresh token for a fresh 15m access token and new refresh token.
   */
  static async refresh(req: Request, res: Response): Promise<void> {
    try {
      const parsed = RefreshTokenSchema.safeParse(req.body || {});
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          error: {
            code: 'REFRESH_TOKEN_MISSING',
            message: parsed.error.issues[0]?.message || 'Refresh token is required.',
          },
        });
        return;
      }

      const rotated = await rotateRefreshToken(parsed.data.refreshToken);
      if (!rotated.ok) {
        const statusCode = rotated.code === 'STUDIO_SUSPENDED' ? 403 : 401;
        res.status(statusCode).json({
          success: false,
          error: { code: rotated.code, message: rotated.message },
        });
        return;
      }

      res.status(200).json({
        success: true,
        token: rotated.tokens.accessToken,
        accessToken: rotated.tokens.accessToken,
        refreshToken: rotated.tokens.refreshToken,
        expiresInSeconds: rotated.tokens.expiresInSeconds,
        user: rotated.user,
        beautician: rotated.beautician,
      });
    } catch (error) {
      logger.error({ error }, 'Token refresh failed');
      res.status(500).json({ success: false, error: { message: 'Failed to refresh session.' } });
    }
  }

  /**
   * POST /api/v1/auth/logout
   * Revoke the caller's access token JTI and refresh token family immediately.
   */
  static async logout(req: Request, res: Response): Promise<void> {
    try {
      const parsed = LogoutSchema.safeParse(req.body || {});
      const authHeader = req.headers['authorization'];
      const accessToken =
        authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;

      const result = await revokeSession({
        accessToken,
        refreshToken: parsed.success ? parsed.data.refreshToken : undefined,
        allDevices: parsed.success ? Boolean(parsed.data.allDevices) : false,
      });

      if (result.beauticianId) {
        invalidateAuthStudioCache(result.beauticianId);
      }

      res.status(200).json({
        success: true,
        revoked: result.revoked,
        message: 'Logged out cleanly.',
      });
    } catch (error) {
      logger.error({ error }, 'Logout failed');
      res.status(500).json({ success: false, error: { message: 'Logout failed.' } });
    }
  }
}

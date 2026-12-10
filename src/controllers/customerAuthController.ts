import crypto from 'crypto';
import { Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { config } from '../config/index.js';
import { getClientIp, isValidDisplayName } from '../lib/httpUtils.js';
import { logger } from '../lib/logger.js';
import { TenDigitPhoneSchema } from '../lib/phoneUtils.js';
import { prisma } from '../lib/prisma.js';
import { OtpService } from '../services/otpService.js';

const CUSTOMER_JWT_TTL_SECONDS = 365 * 86400;

const SendOtpSchema = z.object({
  phone: TenDigitPhoneSchema,
});

const VerifyOtpSchema = z.object({
  phone: TenDigitPhoneSchema,
  otp: z.string().trim().length(6, 'Please enter the 6-digit verification code.'),
});

const CustomerRegisterSchema = z.object({
  phone: TenDigitPhoneSchema,
  fullName: z
    .string()
    .trim()
    .min(2, 'Please enter your full name.')
    .max(120)
    .refine(isValidDisplayName, 'Your name contains invalid special characters.'),
  address: z.string().trim().min(3, 'Please enter your address or use live location.').max(500),
  city: z.string().trim().max(80).optional().nullable(),
  pincode: z.string().trim().max(10).optional().nullable(),
  latitude: z.coerce.number().min(-90).max(90).optional().nullable(),
  longitude: z.coerce.number().min(-180).max(180).optional().nullable(),
});

const CustomerUpdateSchema = z.object({
  fullName: z
    .string()
    .trim()
    .min(2)
    .max(120)
    .refine(isValidDisplayName, 'Your name contains invalid special characters.')
    .optional(),
  address: z.string().trim().min(3).max(500).optional(),
  city: z.string().trim().max(80).optional().nullable(),
  pincode: z.string().trim().max(10).optional().nullable(),
  latitude: z.coerce.number().min(-90).max(90).optional().nullable(),
  longitude: z.coerce.number().min(-180).max(180).optional().nullable(),
});

function signCustomerToken(customerId: string, phone: string): string {
  const jti = crypto.randomUUID();
  return jwt.sign(
    {
      customerId,
      phone,
      scope: 'customer',
      jti,
    },
    config.jwt.secret,
    {
      algorithm: 'HS256',
      expiresIn: CUSTOMER_JWT_TTL_SECONDS,
    }
  );
}

export class CustomerAuthController {
  static async sendOtp(req: Request, res: Response): Promise<void> {
    try {
      const parsed = SendOtpSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          error: {
            message: parsed.error.issues[0]?.message || 'Please enter a valid 10-digit mobile number.',
          },
        });
        return;
      }

      const clientIp = getClientIp(req);
      const result = await OtpService.sendOtp(parsed.data.phone, clientIp);
      if (!result.success) {
        res.status(429).json({
          success: false,
          error: { message: result.message, waitSeconds: result.waitSeconds },
        });
        return;
      }

      res.status(200).json({
        success: true,
        message: result.message,
        waitSeconds: result.waitSeconds,
      });
    } catch (error) {
      logger.error({ error }, 'Customer Send OTP failed');
      res.status(500).json({ success: false, error: { message: 'Internal server error' } });
    }
  }

  static async verifyOtp(req: Request, res: Response): Promise<void> {
    try {
      const parsed = VerifyOtpSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          error: { message: parsed.error.issues[0]?.message || 'Invalid phone or verification code.' },
        });
        return;
      }

      const { phone, otp } = parsed.data;
      const verifyResult = await OtpService.verifyOtp(phone, otp);
      if (!verifyResult.success) {
        res.status(400).json({ success: false, error: { message: verifyResult.message } });
        return;
      }

      const existingCustomer = await prisma.customerAccount.findUnique({
        where: { phone },
      });

      if (!existingCustomer) {
        res.status(200).json({
          success: true,
          isNewUser: true,
          message: 'Phone verified. Please complete your customer details.',
          phone,
        });
        return;
      }

      const token = signCustomerToken(existingCustomer.id, existingCustomer.phone);
      const [updatedCustomer] = await Promise.all([
        prisma.customerAccount.update({
          where: { id: existingCustomer.id },
          data: { lastLoginAt: new Date() },
        }),
        prisma.otpVerification.deleteMany({ where: { phone } }),
      ]);

      res.status(200).json({
        success: true,
        isNewUser: false,
        authenticated: true,
        token,
        customer: updatedCustomer,
      });
    } catch (error) {
      logger.error({ error }, 'Customer Verify OTP failed');
      res.status(500).json({ success: false, error: { message: 'Internal server error' } });
    }
  }

  static async register(req: Request, res: Response): Promise<void> {
    try {
      const parsed = CustomerRegisterSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          error: {
            message: parsed.error.issues[0]?.message || 'Invalid customer profile details.',
          },
        });
        return;
      }

      const { phone, fullName, address, city, pincode, latitude, longitude } = parsed.data;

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

      const customer = await prisma.customerAccount.upsert({
        where: { phone },
        create: {
          phone,
          fullName,
          address,
          city: city || null,
          pincode: pincode || null,
          latitude: typeof latitude === 'number' && Number.isFinite(latitude) ? latitude : null,
          longitude: typeof longitude === 'number' && Number.isFinite(longitude) ? longitude : null,
          lastLoginAt: new Date(),
        },
        update: {
          fullName,
          address,
          city: city || null,
          pincode: pincode || null,
          latitude: typeof latitude === 'number' && Number.isFinite(latitude) ? latitude : null,
          longitude: typeof longitude === 'number' && Number.isFinite(longitude) ? longitude : null,
          lastLoginAt: new Date(),
        },
      });

      await prisma.otpVerification.deleteMany({ where: { phone } });
      const token = signCustomerToken(customer.id, customer.phone);

      res.status(201).json({
        success: true,
        authenticated: true,
        token,
        customer,
      });
    } catch (error) {
      logger.error({ error }, 'Customer Register failed');
      res.status(500).json({ success: false, error: { message: 'Internal server error' } });
    }
  }

  static async me(req: Request, res: Response): Promise<void> {
    try {
      const customerId = req.customer?.customerId;
      if (!customerId) {
        res.status(401).json({ success: false, error: { message: 'Unauthorized' } });
        return;
      }

      const customer = await prisma.customerAccount.findUnique({
        where: { id: customerId },
      });

      if (!customer) {
        res.status(404).json({ success: false, error: { message: 'Customer account not found.' } });
        return;
      }

      res.status(200).json({ success: true, customer });
    } catch (error) {
      logger.error({ error }, 'Fetch customer profile failed');
      res.status(500).json({ success: false, error: { message: 'Internal server error' } });
    }
  }

  static async updateMe(req: Request, res: Response): Promise<void> {
    try {
      const customerId = req.customer?.customerId;
      if (!customerId) {
        res.status(401).json({ success: false, error: { message: 'Unauthorized' } });
        return;
      }

      const parsed = CustomerUpdateSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          error: { message: parsed.error.issues[0]?.message || 'Invalid customer update payload.' },
        });
        return;
      }

      const data = parsed.data;
      const updated = await prisma.customerAccount.update({
        where: { id: customerId },
        data: {
          ...(data.fullName !== undefined ? { fullName: data.fullName } : {}),
          ...(data.address !== undefined ? { address: data.address } : {}),
          ...(data.city !== undefined ? { city: data.city } : {}),
          ...(data.pincode !== undefined ? { pincode: data.pincode } : {}),
          ...(data.latitude !== undefined ? { latitude: data.latitude } : {}),
          ...(data.longitude !== undefined ? { longitude: data.longitude } : {}),
        },
      });

      res.status(200).json({ success: true, customer: updated });
    } catch (error) {
      logger.error({ error }, 'Update customer profile failed');
      res.status(500).json({ success: false, error: { message: 'Internal server error' } });
    }
  }

  static async logout(req: Request, res: Response): Promise<void> {
    try {
      const jti = req.customer?.jti;
      if (jti) {
        await prisma.revokedAccessToken.upsert({
          where: { jti },
          create: {
            jti,
            expiresAt: new Date(Date.now() + CUSTOMER_JWT_TTL_SECONDS * 1000),
          },
          update: {},
        });
      }
      res.status(200).json({ success: true, message: 'Customer signed out.' });
    } catch (error) {
      logger.error({ error }, 'Customer logout failed');
      res.status(500).json({ success: false, error: { message: 'Internal server error' } });
    }
  }
}

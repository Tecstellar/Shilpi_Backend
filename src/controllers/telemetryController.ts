import { Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { clearAdminCache } from './adminController.js';

const telemetryEventSchema = z.object({
  beauticianId: z.string().uuid().optional().nullable(),
  deviceId: z.string().max(80).optional().nullable(),
  platform: z.enum(['Android', 'iOS', 'Web']).default('Android'),
  appVersion: z.string().max(30).default('1.0.0'),
  screenName: z.string().min(1).max(80),
  actionName: z.string().max(80).default('screen_view'),
  batteryPct: z.number().int().min(0).max(100).optional().nullable(),
  isCharging: z.boolean().optional().nullable(),
  networkType: z.string().max(30).optional().nullable(),
  latencyMs: z.number().int().min(0).max(120000).optional().nullable(),
  deviceModel: z.string().max(80).optional().nullable(),
  osVersion: z.string().max(40).optional().nullable(),
});

const bugReportSchema = z.object({
  beauticianId: z.string().uuid().optional().nullable(),
  shopName: z.string().max(150).optional().nullable(),
  ownerPhone: z.string().max(20).optional().nullable(),
  platform: z.enum(['Android', 'iOS', 'Web']).default('Android'),
  appVersion: z.string().max(30).default('1.0.0'),
  screenName: z.string().min(1).max(80).default('App'),
  severity: z.enum(['low', 'medium', 'high', 'critical']).default('medium'),
  errorMessage: z.string().min(1).max(4000),
  stackTrace: z.string().max(12000).optional().nullable(),
});

export class TelemetryController {
  static async recordEvent(req: Request, res: Response): Promise<void> {
    try {
      const parsed = telemetryEventSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ success: false, message: 'Invalid telemetry payload' });
        return;
      }
      const d = parsed.data;
      const created = await prisma.appTelemetryEvent.create({
        data: {
          beauticianId: d.beauticianId || req.beauticianId || null,
          deviceId: d.deviceId || null,
          platform: d.platform,
          appVersion: d.appVersion,
          screenName: d.screenName,
          actionName: d.actionName,
          batteryPct: d.batteryPct ?? null,
          isCharging: d.isCharging ?? null,
          networkType: d.networkType || null,
          latencyMs: d.latencyMs ?? null,
          deviceModel: d.deviceModel || null,
          osVersion: d.osVersion || null,
        },
      });
      res.status(201).json({ success: true, id: created.id });
    } catch {
      res.status(500).json({ success: false, message: 'Failed to store telemetry event' });
    }
  }

  static async recordBug(req: Request, res: Response): Promise<void> {
    try {
      const parsed = bugReportSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ success: false, message: 'Invalid bug report payload' });
        return;
      }
      const d = parsed.data;
      const created = await prisma.appBugReport.create({
        data: {
          beauticianId: d.beauticianId || req.beauticianId || null,
          shopName: d.shopName || null,
          ownerPhone: d.ownerPhone || null,
          platform: d.platform,
          appVersion: d.appVersion,
          screenName: d.screenName,
          severity: d.severity,
          errorMessage: d.errorMessage,
          stackTrace: d.stackTrace || null,
          status: 'Open',
        },
      });
      // Only invalidate bug-report view, never full admin cache storm
      clearAdminCache('app-bugs');
      res.status(201).json({ success: true, id: created.id });
    } catch {
      res.status(500).json({ success: false, message: 'Failed to store bug report' });
    }
  }
}

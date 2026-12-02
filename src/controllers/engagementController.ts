import { Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { logger } from '../lib/logger.js';
import { config } from '../config/index.js';
import { isValidUuid } from '../lib/httpUtils.js';
import {
  deliverPushBroadcastById,
  doesBeauticianMatchTarget,
  getEngagementKpis,
  notifyMerchantSupportReply,
  resolveTargetBeauticianIds,
} from '../services/engagementService.js';

const AUDIENCE_ENUM = z.enum([
  'all',
  'active_7d',
  'no_orders',
  'has_orders',
  'active_today',
  'individual',
]);

const UploadAssetSchema = z.object({
  filename: z.string().trim().min(1).max(180).default('upload.png'),
  mimeType: z
    .enum(['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif'])
    .default('image/png'),
  dataBase64: z.string().min(16).max(5_200_000),
});

const CreatePopupSchema = z.object({
  title: z.string().trim().max(160).optional().nullable(),
  targetAudience: AUDIENCE_ENUM.default('all'),
  targetBeauticianId: z.string().uuid().optional().nullable(),
  targetState: z.string().trim().max(60).optional().nullable(),
  targetCity: z.string().trim().max(60).optional().nullable(),
  placement: z.enum(['full_screen_75', 'banner_25']).default('full_screen_75'),
  displayType: z.enum(['single_image', 'carousel']).default('single_image'),
  images: z.array(z.string().trim().min(1).max(2048)).min(1, 'Please upload at least one image.').max(10),
  dismissible: z.boolean().default(true),
  startDate: z.string().min(1),
  endDate: z.string().min(1),
  actionLabel: z.string().trim().max(80).optional().nullable(),
  appRoute: z.string().trim().max(60).default('home'),
  createdBy: z.string().trim().max(150).optional().nullable(),
});

const UpdatePopupSchema = z.object({
  isActive: z.boolean().optional(),
  dismissible: z.boolean().optional(),
});

const CreateBroadcastSchema = z.object({
  title: z.string().trim().min(1, 'Campaign title is required.').max(160),
  message: z.string().trim().min(1, 'Notification message is required.').max(2000),
  targetAudience: AUDIENCE_ENUM.default('all'),
  targetBeauticianId: z.string().uuid().optional().nullable(),
  targetState: z.string().trim().max(60).optional().nullable(),
  targetCity: z.string().trim().max(60).optional().nullable(),
  imageUrl: z.string().trim().max(2048).optional().nullable(),
  deliveryMode: z.enum(['immediate', 'scheduled']).default('immediate'),
  scheduledAt: z.string().optional().nullable(),
  createdBy: z.string().trim().max(150).optional().nullable(),
});

const CreateSupportTicketSchema = z.object({
  subject: z.string().trim().max(160).optional(),
  issue: z.string().trim().min(3, 'Please describe your issue.').max(3000),
});

const ReplySupportTicketSchema = z.object({
  adminReply: z.string().trim().min(1, 'Reply message cannot be empty.').max(3000),
  status: z.enum(['replied', 'resolved']).default('replied'),
  repliedBy: z.string().trim().max(150).optional().nullable(),
});

const UpdateSupportStatusSchema = z.object({
  status: z.enum(['open', 'replied', 'resolved']),
});

const RegisterPushTokenSchema = z.object({
  token: z.string().trim().min(8).max(255),
  deviceOs: z.string().trim().max(20).default('android'),
});

function resolvePublicApiBaseUrl(req: Request): string {
  if (config.payu.callbackBaseUrl) {
    return config.payu.callbackBaseUrl;
  }
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0]?.trim();
  const proto = forwardedProto || req.protocol || 'http';
  const host = req.get('host') || `localhost:${config.port}`;
  return `${proto}://${host}`;
}

function normalizeImageInput(rawBase64: string): string {
  const trimmed = rawBase64.trim();
  const commaIdx = trimmed.indexOf(',');
  if (trimmed.startsWith('data:') && commaIdx !== -1) {
    return trimmed.slice(commaIdx + 1);
  }
  return trimmed;
}

export class EngagementController {
  // ─── Image Assets ──────────────────────────────────────────────────────────

  static async uploadAsset(req: Request, res: Response): Promise<void> {
    try {
      const parsed = UploadAssetSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          error: { message: parsed.error.issues[0]?.message || 'Invalid image payload.' },
        });
        return;
      }

      const rawBase64 = normalizeImageInput(parsed.data.dataBase64);
      const buf = Buffer.from(rawBase64, 'base64');
      if (buf.length === 0 || buf.length > 3_600_000) {
        res.status(400).json({
          success: false,
          error: { message: 'Image file must be non-empty and under 3.5 MB.' },
        });
        return;
      }

      const mimeType =
        parsed.data.mimeType === 'image/jpg' ? 'image/jpeg' : parsed.data.mimeType;

      const asset = await prisma.engagementAsset.create({
        data: {
          filename: parsed.data.filename,
          mimeType,
          sizeBytes: buf.length,
          dataBase64: rawBase64,
        },
        select: {
          id: true,
          filename: true,
          mimeType: true,
          sizeBytes: true,
          createdAt: true,
        },
      });

      const baseUrl = resolvePublicApiBaseUrl(req);
      const url = `${baseUrl}/api/v1/engagement/assets/${asset.id}`;

      res.status(201).json({
        success: true,
        data: {
          ...asset,
          url,
        },
      });
    } catch (error) {
      logger.error({ error }, 'Engagement asset upload failed');
      res.status(500).json({ success: false, error: { message: 'Failed to upload image.' } });
    }
  }

  static async serveAsset(req: Request, res: Response): Promise<void> {
    try {
      const id = String(req.params.id || '').trim();
      if (!isValidUuid(id)) {
        res.status(400).send('Invalid asset ID');
        return;
      }

      const asset = await prisma.engagementAsset.findUnique({
        where: { id },
        select: { mimeType: true, dataBase64: true },
      });

      if (!asset) {
        res.status(404).send('Asset not found');
        return;
      }

      const buf = Buffer.from(asset.dataBase64, 'base64');
      res.setHeader('Content-Type', asset.mimeType);
      res.setHeader('Content-Length', String(buf.length));
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.status(200).send(buf);
    } catch (error) {
      logger.error({ error }, 'Serve engagement asset failed');
      res.status(500).send('Asset error');
    }
  }

  // ─── Admin Engagement Overview, Pop-ups & Push Broadcasts ──────────────────

  static async getAdminOverview(_req: Request, res: Response): Promise<void> {
    try {
      const [kpis, popups, broadcasts, merchants] = await Promise.all([
        getEngagementKpis(),
        prisma.inAppPopup.findMany({
          orderBy: { createdAt: 'desc' },
          take: 60,
          include: {
            _count: { select: { dismissals: true } },
          },
        }),
        prisma.pushBroadcast.findMany({
          orderBy: { createdAt: 'desc' },
          take: 80,
        }),
        prisma.beautician.findMany({
          where: { status: 'active' },
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            businessName: true,
            ownerName: true,
            phone: true,
            city: true,
            state: true,
          },
        }),
      ]);

      const stateSet = new Set<string>();
      const citySet = new Set<string>();
      for (const m of merchants) {
        if (m.state && m.state.trim()) stateSet.add(m.state.trim());
        if (m.city && m.city.trim()) citySet.add(m.city.trim());
      }

      res.status(200).json({
        success: true,
        data: {
          kpis,
          popups: popups.map((p) => ({
            ...p,
            images: Array.isArray(p.images) ? p.images : [],
            dismissCount: p._count.dismissals,
          })),
          broadcasts,
          filters: {
            states: Array.from(stateSet).sort((a, b) => a.localeCompare(b)),
            cities: Array.from(citySet).sort((a, b) => a.localeCompare(b)),
            merchants: merchants.map((m) => ({
              id: m.id,
              businessName: m.businessName,
              ownerName: m.ownerName,
              phone: m.phone,
              city: m.city || '',
              state: m.state || '',
            })),
          },
        },
      });
    } catch (error) {
      logger.error({ error }, 'Fetch engagement admin overview failed');
      res.status(500).json({ success: false, error: { message: 'Failed to load engagement data.' } });
    }
  }

  static async createPopup(req: Request, res: Response): Promise<void> {
    try {
      const parsed = CreatePopupSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          error: { message: parsed.error.issues[0]?.message || 'Invalid pop-up payload.' },
        });
        return;
      }

      const d = parsed.data;
      if (d.targetAudience === 'individual' && !d.targetBeauticianId) {
        res.status(400).json({
          success: false,
          error: { message: 'Please select an individual user for this target audience.' },
        });
        return;
      }

      const startDate = new Date(d.startDate);
      const endDate = new Date(d.endDate);
      if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime()) || endDate < startDate) {
        res.status(400).json({
          success: false,
          error: { message: 'Please provide valid Start and End dates (End >= Start).' },
        });
        return;
      }

      // If endDate was given as YYYY-MM-DD, extend to 23:59:59 UTC so end date stays inclusive
      if (/^\d{4}-\d{2}-\d{2}$/.test(d.endDate.trim())) {
        endDate.setUTCHours(23, 59, 59, 999);
      }

      const popup = await prisma.inAppPopup.create({
        data: {
          title: d.title || null,
          targetAudience: d.targetAudience,
          targetBeauticianId: d.targetBeauticianId || null,
          targetState: d.targetState || null,
          targetCity: d.targetCity || null,
          placement: d.placement,
          displayType: d.displayType,
          images: d.images,
          dismissible: d.dismissible,
          startDate,
          endDate,
          actionLabel: d.actionLabel || null,
          appRoute: d.appRoute || 'home',
          isActive: true,
          createdBy: d.createdBy || null,
        },
      });

      const estimatedRecipients = (
        await resolveTargetBeauticianIds({
          targetAudience: d.targetAudience,
          targetBeauticianId: d.targetBeauticianId,
          targetState: d.targetState,
          targetCity: d.targetCity,
        })
      ).length;

      res.status(201).json({
        success: true,
        data: { ...popup, estimatedRecipients },
      });
    } catch (error) {
      logger.error({ error }, 'Create in-app popup failed');
      res.status(500).json({ success: false, error: { message: 'Could not publish in-app pop-up.' } });
    }
  }

  static async updatePopup(req: Request, res: Response): Promise<void> {
    try {
      const id = String(req.params.id || '').trim();
      if (!isValidUuid(id)) {
        res.status(400).json({ success: false, error: { message: 'Invalid pop-up ID.' } });
        return;
      }

      const parsed = UpdatePopupSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ success: false, error: { message: 'Invalid update payload.' } });
        return;
      }

      const updated = await prisma.inAppPopup.update({
        where: { id },
        data: {
          ...(parsed.data.isActive !== undefined ? { isActive: parsed.data.isActive } : {}),
          ...(parsed.data.dismissible !== undefined ? { dismissible: parsed.data.dismissible } : {}),
        },
      });

      res.status(200).json({ success: true, data: updated });
    } catch (error) {
      logger.error({ error }, 'Update in-app popup failed');
      res.status(500).json({ success: false, error: { message: 'Could not update pop-up.' } });
    }
  }

  static async deletePopup(req: Request, res: Response): Promise<void> {
    try {
      const id = String(req.params.id || '').trim();
      if (!isValidUuid(id)) {
        res.status(400).json({ success: false, error: { message: 'Invalid pop-up ID.' } });
        return;
      }

      await prisma.inAppPopup.delete({ where: { id } });
      res.status(200).json({ success: true });
    } catch (error) {
      logger.error({ error }, 'Delete in-app popup failed');
      res.status(500).json({ success: false, error: { message: 'Could not delete pop-up.' } });
    }
  }

  static async createBroadcast(req: Request, res: Response): Promise<void> {
    try {
      const parsed = CreateBroadcastSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          error: { message: parsed.error.issues[0]?.message || 'Invalid broadcast payload.' },
        });
        return;
      }

      const d = parsed.data;
      if (d.targetAudience === 'individual' && !d.targetBeauticianId) {
        res.status(400).json({
          success: false,
          error: { message: 'Please select an individual user for this push broadcast.' },
        });
        return;
      }

      let scheduledDate: Date | null = null;
      if (d.deliveryMode === 'scheduled') {
        if (!d.scheduledAt) {
          res.status(400).json({
            success: false,
            error: { message: 'Please pick a scheduled date and time.' },
          });
          return;
        }
        scheduledDate = new Date(d.scheduledAt);
        if (Number.isNaN(scheduledDate.getTime())) {
          res.status(400).json({
            success: false,
            error: { message: 'Invalid scheduled date/time.' },
          });
          return;
        }
      }

      const initialStatus = d.deliveryMode === 'scheduled' ? 'scheduled' : 'pending_immediate';

      const created = await prisma.pushBroadcast.create({
        data: {
          title: d.title,
          message: d.message,
          targetAudience: d.targetAudience,
          targetBeauticianId: d.targetBeauticianId || null,
          targetState: d.targetState || null,
          targetCity: d.targetCity || null,
          imageUrl: d.imageUrl || null,
          deliveryMode: d.deliveryMode,
          scheduledAt: scheduledDate,
          status: initialStatus,
          createdBy: d.createdBy || null,
        },
      });

      if (d.deliveryMode === 'immediate' || (scheduledDate && scheduledDate.getTime() <= Date.now())) {
        await deliverPushBroadcastById(created.id);
      }

      const latest = await prisma.pushBroadcast.findUnique({ where: { id: created.id } });
      res.status(201).json({ success: true, data: latest || created });
    } catch (error) {
      logger.error({ error }, 'Create push broadcast failed');
      res.status(500).json({ success: false, error: { message: 'Could not create push broadcast.' } });
    }
  }

  static async cancelBroadcast(req: Request, res: Response): Promise<void> {
    try {
      const id = String(req.params.id || '').trim();
      if (!isValidUuid(id)) {
        res.status(400).json({ success: false, error: { message: 'Invalid broadcast ID.' } });
        return;
      }

      const result = await prisma.pushBroadcast.updateMany({
        where: { id, status: 'scheduled' },
        data: { status: 'cancelled' },
      });

      if (result.count === 0) {
        res.status(409).json({
          success: false,
          error: { message: 'Only scheduled broadcasts that have not yet been sent can be cancelled.' },
        });
        return;
      }

      const updated = await prisma.pushBroadcast.findUnique({ where: { id } });
      res.status(200).json({ success: true, data: updated });
    } catch (error) {
      logger.error({ error }, 'Cancel scheduled broadcast failed');
      res.status(500).json({ success: false, error: { message: 'Could not cancel scheduled broadcast.' } });
    }
  }

  static async deleteBroadcast(req: Request, res: Response): Promise<void> {
    try {
      const id = String(req.params.id || '').trim();
      if (!isValidUuid(id)) {
        res.status(400).json({ success: false, error: { message: 'Invalid broadcast ID.' } });
        return;
      }

      await prisma.pushBroadcast.delete({ where: { id } });
      res.status(200).json({ success: true });
    } catch (error) {
      logger.error({ error }, 'Delete broadcast failed');
      res.status(500).json({ success: false, error: { message: 'Could not delete broadcast.' } });
    }
  }

  // ─── Admin Support Desk ────────────────────────────────────────────────────

  static async listAdminSupportTickets(_req: Request, res: Response): Promise<void> {
    try {
      const tickets = await prisma.supportTicket.findMany({
        orderBy: { createdAt: 'desc' },
        take: 150,
      });

      const summary = {
        total: tickets.length,
        open: tickets.filter((t) => t.status === 'open').length,
        replied: tickets.filter((t) => t.status === 'replied').length,
        resolved: tickets.filter((t) => t.status === 'resolved').length,
      };

      res.status(200).json({
        success: true,
        data: { summary, tickets },
      });
    } catch (error) {
      logger.error({ error }, 'List admin support tickets failed');
      res.status(500).json({ success: false, error: { message: 'Failed to load support tickets.' } });
    }
  }

  static async replySupportTicket(req: Request, res: Response): Promise<void> {
    try {
      const id = String(req.params.id || '').trim();
      if (!isValidUuid(id)) {
        res.status(400).json({ success: false, error: { message: 'Invalid ticket ID.' } });
        return;
      }

      const parsed = ReplySupportTicketSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          error: { message: parsed.error.issues[0]?.message || 'Invalid reply payload.' },
        });
        return;
      }

      const existing = await prisma.supportTicket.findUnique({ where: { id } });
      if (!existing) {
        res.status(404).json({ success: false, error: { message: 'Support ticket not found.' } });
        return;
      }

      const updated = await prisma.supportTicket.update({
        where: { id },
        data: {
          adminReply: parsed.data.adminReply,
          status: parsed.data.status,
          repliedBy: parsed.data.repliedBy || 'Shilpi Support Desk',
          repliedAt: new Date(),
          replyPopupAckedAt: null,
        },
      });

      await notifyMerchantSupportReply({
        beauticianId: existing.beauticianId,
        ticketId: existing.id,
        subject: existing.subject,
        replyMessage: parsed.data.adminReply,
      });

      res.status(200).json({ success: true, data: updated });
    } catch (error) {
      logger.error({ error }, 'Reply support ticket failed');
      res.status(500).json({ success: false, error: { message: 'Failed to send reply.' } });
    }
  }

  static async updateSupportTicketStatus(req: Request, res: Response): Promise<void> {
    try {
      const id = String(req.params.id || '').trim();
      if (!isValidUuid(id)) {
        res.status(400).json({ success: false, error: { message: 'Invalid ticket ID.' } });
        return;
      }

      const parsed = UpdateSupportStatusSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ success: false, error: { message: 'Invalid status value.' } });
        return;
      }

      const updated = await prisma.supportTicket.update({
        where: { id },
        data: { status: parsed.data.status },
      });

      res.status(200).json({ success: true, data: updated });
    } catch (error) {
      logger.error({ error }, 'Update support ticket status failed');
      res.status(500).json({ success: false, error: { message: 'Failed to update ticket status.' } });
    }
  }

  // ─── Mobile App Endpoints (JWT Authenticated) ──────────────────────────────

  static async registerPushToken(req: Request, res: Response): Promise<void> {
    try {
      const beauticianId = req.beauticianId!;
      const parsed = RegisterPushTokenSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ success: false, error: { message: 'Invalid push token.' } });
        return;
      }

      await prisma.deviceToken.upsert({
        where: { fcmToken: parsed.data.token },
        update: {
          beauticianId,
          deviceOs: parsed.data.deviceOs,
        },
        create: {
          beauticianId,
          fcmToken: parsed.data.token,
          deviceOs: parsed.data.deviceOs,
        },
      });

      res.status(200).json({ success: true });
    } catch (error) {
      logger.error({ error }, 'Register push token failed');
      res.status(500).json({ success: false, error: { message: 'Could not register push token.' } });
    }
  }

  static async getActivePopupsForMerchant(req: Request, res: Response): Promise<void> {
    try {
      const beauticianId = req.beauticianId!;
      const now = new Date();

      const [candidates, dismissals] = await Promise.all([
        prisma.inAppPopup.findMany({
          where: {
            isActive: true,
            startDate: { lte: now },
            endDate: { gte: now },
          },
          orderBy: { createdAt: 'desc' },
          take: 25,
        }),
        prisma.inAppPopupDismissal.findMany({
          where: { beauticianId },
          select: { popupId: true },
        }),
      ]);

      const dismissedSet = new Set(dismissals.map((d) => d.popupId));
      const eligible = [];

      for (const popup of candidates) {
        if (popup.dismissible && dismissedSet.has(popup.id)) {
          continue;
        }
        const matched = await doesBeauticianMatchTarget(beauticianId, {
          targetAudience: popup.targetAudience,
          targetBeauticianId: popup.targetBeauticianId,
          targetState: popup.targetState,
          targetCity: popup.targetCity,
        });
        if (matched) {
          eligible.push({
            id: popup.id,
            title: popup.title,
            placement: popup.placement,
            displayType: popup.displayType,
            images: Array.isArray(popup.images) ? popup.images : [],
            dismissible: popup.dismissible,
            actionLabel: popup.actionLabel,
            appRoute: popup.appRoute,
            startDate: popup.startDate,
            endDate: popup.endDate,
          });
        }
      }

      res.status(200).json({ success: true, data: eligible });
    } catch (error) {
      logger.error({ error }, 'Fetch active popups for merchant failed');
      res.status(500).json({ success: false, error: { message: 'Failed to load pop-ups.' } });
    }
  }

  static async acknowledgePopup(req: Request, res: Response): Promise<void> {
    try {
      const beauticianId = req.beauticianId!;
      const popupId = String(req.params.id || '').trim();
      if (!isValidUuid(popupId)) {
        res.status(400).json({ success: false, error: { message: 'Invalid pop-up ID.' } });
        return;
      }

      const actionTaken = req.body?.actionTaken === 'clicked' ? 'clicked' : 'dismissed';

      await prisma.inAppPopupDismissal.upsert({
        where: {
          popupId_beauticianId: { popupId, beauticianId },
        },
        update: { actionTaken },
        create: { popupId, beauticianId, actionTaken },
      });

      res.status(200).json({ success: true });
    } catch (error) {
      logger.error({ error }, 'Acknowledge popup failed');
      res.status(500).json({ success: false, error: { message: 'Could not acknowledge pop-up.' } });
    }
  }

  static async listMerchantNotifications(req: Request, res: Response): Promise<void> {
    try {
      const beauticianId = req.beauticianId!;
      const [rows, pendingSupportPopups] = await Promise.all([
        prisma.notification.findMany({
          where: { beauticianId },
          orderBy: { createdAt: 'desc' },
          take: 60,
        }),
        prisma.supportTicket.findMany({
          where: {
            beauticianId,
            adminReply: { not: null },
            replyPopupAckedAt: null,
          },
          orderBy: { repliedAt: 'desc' },
          take: 5,
        }),
      ]);

      res.status(200).json({
        success: true,
        data: {
          notifications: rows,
          pendingSupportReplies: pendingSupportPopups,
        },
      });
    } catch (error) {
      logger.error({ error }, 'List merchant notifications failed');
      res.status(500).json({ success: false, error: { message: 'Failed to fetch notifications.' } });
    }
  }

  static async markNotificationsRead(req: Request, res: Response): Promise<void> {
    try {
      const beauticianId = req.beauticianId!;
      const ids = Array.isArray(req.body?.ids)
        ? req.body.ids.filter((id: unknown) => typeof id === 'string' && isValidUuid(id))
        : [];
      const markAll = Boolean(req.body?.all);

      if (markAll) {
        await prisma.notification.updateMany({
          where: { beauticianId, isRead: false },
          data: { isRead: true },
        });
      } else if (ids.length > 0) {
        await prisma.notification.updateMany({
          where: { beauticianId, id: { in: ids } },
          data: { isRead: true },
        });
      }

      res.status(200).json({ success: true });
    } catch (error) {
      logger.error({ error }, 'Mark notifications read failed');
      res.status(500).json({ success: false, error: { message: 'Failed to update read status.' } });
    }
  }

  static async createSupportTicket(req: Request, res: Response): Promise<void> {
    try {
      const beauticianId = req.beauticianId!;
      const parsed = CreateSupportTicketSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          error: { message: parsed.error.issues[0]?.message || 'Please describe your issue.' },
        });
        return;
      }

      const beautician = await prisma.beautician.findUnique({
        where: { id: beauticianId },
        select: {
          ownerName: true,
          businessName: true,
          phone: true,
          city: true,
          state: true,
        },
      });

      if (!beautician) {
        res.status(404).json({ success: false, error: { message: 'Studio profile not found.' } });
        return;
      }

      const ticket = await prisma.supportTicket.create({
        data: {
          beauticianId,
          merchantName: beautician.ownerName || beautician.businessName,
          studioName: beautician.businessName,
          phone: beautician.phone,
          city: beautician.city || null,
          state: beautician.state || null,
          subject: parsed.data.subject?.trim() || 'App Settings Support Request',
          issue: parsed.data.issue,
          status: 'open',
        },
      });

      res.status(201).json({ success: true, data: ticket });
    } catch (error) {
      logger.error({ error }, 'Create support ticket failed');
      res.status(500).json({ success: false, error: { message: 'Could not submit support request.' } });
    }
  }

  static async listMySupportTickets(req: Request, res: Response): Promise<void> {
    try {
      const beauticianId = req.beauticianId!;
      const tickets = await prisma.supportTicket.findMany({
        where: { beauticianId },
        orderBy: { createdAt: 'desc' },
        take: 25,
      });

      res.status(200).json({ success: true, data: tickets });
    } catch (error) {
      logger.error({ error }, 'List merchant support tickets failed');
      res.status(500).json({ success: false, error: { message: 'Failed to load support tickets.' } });
    }
  }

  static async acknowledgeSupportReplyPopup(req: Request, res: Response): Promise<void> {
    try {
      const beauticianId = req.beauticianId!;
      const id = String(req.params.id || '').trim();
      if (!isValidUuid(id)) {
        res.status(400).json({ success: false, error: { message: 'Invalid ticket ID.' } });
        return;
      }

      await prisma.supportTicket.updateMany({
        where: { id, beauticianId },
        data: { replyPopupAckedAt: new Date() },
      });

      res.status(200).json({ success: true });
    } catch (error) {
      logger.error({ error }, 'Acknowledge support reply popup failed');
      res.status(500).json({ success: false, error: { message: 'Failed to acknowledge reply popup.' } });
    }
  }
}

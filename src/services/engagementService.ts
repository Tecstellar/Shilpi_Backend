import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { logger } from '../lib/logger.js';

export type AudienceSegment =
  | 'all'
  | 'active_7d'
  | 'no_orders'
  | 'has_orders'
  | 'active_today'
  | 'individual';

export interface TargetFilterInput {
  targetAudience: string;
  targetBeauticianId?: string | null;
  targetState?: string | null;
  targetCity?: string | null;
}

function getStartOfTodayIstUtc(): Date {
  // IST is UTC+05:30 (19,800,000 ms)
  const istOffsetMs = 5.5 * 60 * 60 * 1000;
  const istNow = new Date(Date.now() + istOffsetMs);
  const istMidnightUtcMs =
    Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), istNow.getUTCDate()) - istOffsetMs;
  return new Date(istMidnightUtcMs);
}

function normalizeFilterString(val?: string | null): string | null {
  const cleaned = String(val || '').trim();
  if (!cleaned || cleaned.toLowerCase() === 'all') return null;
  return cleaned;
}

/**
 * Builds the Prisma `where` clause matching the requested engagement audience + geo filters.
 */
export function buildTargetBeauticianWhere(
  filter: TargetFilterInput
): Prisma.BeauticianWhereInput {
  const where: Prisma.BeauticianWhereInput = {
    status: 'active',
  };

  const state = normalizeFilterString(filter.targetState);
  const city = normalizeFilterString(filter.targetCity);

  if (state) {
    where.state = { equals: state, mode: 'insensitive' };
  }
  if (city) {
    where.city = { equals: city, mode: 'insensitive' };
  }

  const now = Date.now();
  const sevenDaysAgo = new Date(now - 7 * 24 * 60 * 60 * 1000);
  const startOfToday = getStartOfTodayIstUtc();

  switch (filter.targetAudience as AudienceSegment) {
    case 'individual':
      if (filter.targetBeauticianId) {
        where.id = filter.targetBeauticianId;
      } else {
        where.id = '00000000-0000-0000-0000-000000000000';
      }
      break;

    case 'no_orders':
      where.bookings = { none: {} };
      break;

    case 'has_orders':
      where.bookings = { some: {} };
      break;

    case 'active_today':
      where.OR = [
        { bookings: { some: { createdAt: { gte: startOfToday } } } },
        { auditLogs: { some: { timestamp: { gte: startOfToday } } } },
        { users: { some: { lastLoginAt: { gte: startOfToday } } } },
      ];
      break;

    case 'active_7d':
      where.OR = [
        { bookings: { some: { createdAt: { gte: sevenDaysAgo } } } },
        { auditLogs: { some: { timestamp: { gte: sevenDaysAgo } } } },
        { users: { some: { lastLoginAt: { gte: sevenDaysAgo } } } },
      ];
      break;

    case 'all':
    default:
      break;
  }

  return where;
}

export async function resolveTargetBeauticianIds(
  filter: TargetFilterInput
): Promise<string[]> {
  const where = buildTargetBeauticianWhere(filter);
  const rows = await prisma.beautician.findMany({
    where,
    select: { id: true },
  });
  return rows.map((r) => r.id);
}

/**
 * Checks whether a single authenticated beautician matches a popup's targeting rules.
 */
export async function doesBeauticianMatchTarget(
  beauticianId: string,
  filter: TargetFilterInput
): Promise<boolean> {
  const baseWhere = buildTargetBeauticianWhere(filter);
  const matched = await prisma.beautician.findFirst({
    where: {
      AND: [baseWhere, { id: beauticianId }],
    },
    select: { id: true },
  });
  return Boolean(matched);
}

/**
 * Sends push notifications in batches to registered Expo/FCM push tokens via Expo Push API.
 */
export async function sendPushToBeauticians(params: {
  beauticianIds: string[];
  title: string;
  body: string;
  imageUrl?: string | null;
  data?: Record<string, any>;
}): Promise<number> {
  if (params.beauticianIds.length === 0) return 0;

  const tokens = await prisma.deviceToken.findMany({
    where: {
      beauticianId: { in: params.beauticianIds },
    },
    select: { fcmToken: true },
  });

  const expoTokens = tokens
    .map((t) => String(t.fcmToken || '').trim())
    .filter((tok) => tok.startsWith('ExponentPushToken[') || tok.startsWith('ExpoPushToken['));

  if (expoTokens.length === 0) return 0;

  let sentCount = 0;
  const chunkSize = 100;

  for (let i = 0; i < expoTokens.length; i += chunkSize) {
    const chunk = expoTokens.slice(i, i + chunkSize);
    const messages = chunk.map((to) => ({
      to,
      sound: 'default',
      title: params.title,
      body: params.body,
      data: params.data || {},
      ...(params.imageUrl ? { richContent: { image: params.imageUrl } } : {}),
    }));

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10_000);
    try {
      const res = await fetch('https://exp.host/--/api/v2/push/send', {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(messages),
        signal: controller.signal,
      });
      if (res.ok) {
        sentCount += chunk.length;
      }
    } catch (err) {
      logger.warn({ err }, 'Expo push batch request skipped');
    } finally {
      clearTimeout(timeout);
    }
  }

  return sentCount;
}

/**
 * Atomically claims and delivers a push broadcast campaign to matching merchants.
 */
export async function deliverPushBroadcastById(broadcastId: string): Promise<void> {
  const claimed = await prisma.pushBroadcast.updateMany({
    where: {
      id: broadcastId,
      status: { in: ['scheduled', 'pending_immediate'] },
    },
    data: { status: 'processing' },
  });

  if (claimed.count === 0) return;

  const campaign = await prisma.pushBroadcast.findUnique({
    where: { id: broadcastId },
  });
  if (!campaign) return;

  try {
    const targetIds = await resolveTargetBeauticianIds({
      targetAudience: campaign.targetAudience,
      targetBeauticianId: campaign.targetBeauticianId,
      targetState: campaign.targetState,
      targetCity: campaign.targetCity,
    });

    if (targetIds.length > 0) {
      const batchSize = 500;
      for (let i = 0; i < targetIds.length; i += batchSize) {
        const slice = targetIds.slice(i, i + batchSize);
        await prisma.notification.createMany({
          data: slice.map((beauticianId) => ({
            beauticianId,
            type: 'broadcast',
            title: campaign.title,
            message: campaign.message,
            imageUrl: campaign.imageUrl || null,
            actionUrl: 'notifications',
            meta: {
              broadcastId: campaign.id,
              kind: 'push_broadcast',
            },
            isRead: false,
          })),
        });
      }
    }

    const pushSentCount = await sendPushToBeauticians({
      beauticianIds: targetIds,
      title: campaign.title,
      body: campaign.message,
      imageUrl: campaign.imageUrl,
      data: {
        type: 'broadcast',
        broadcastId: campaign.id,
        screen: 'notifications',
      },
    });

    await prisma.pushBroadcast.update({
      where: { id: campaign.id },
      data: {
        status: 'sent',
        sentAt: new Date(),
        recipientCount: targetIds.length,
        pushSentCount,
        errorMessage: null,
      },
    });
  } catch (err: any) {
    logger.error({ err, broadcastId }, 'Push broadcast delivery failed');
    await prisma.pushBroadcast.update({
      where: { id: campaign.id },
      data: {
        status: 'failed',
        errorMessage: err?.message || 'Broadcast delivery failed',
      },
    });
  }
}

/**
 * Records a persistent Support Reply notification and attempts device push delivery.
 */
export async function notifyMerchantSupportReply(params: {
  beauticianId: string;
  ticketId: string;
  subject: string;
  replyMessage: string;
}): Promise<void> {
  await prisma.notification.create({
    data: {
      beauticianId: params.beauticianId,
      type: 'support_reply',
      title: 'Support Desk Reply',
      message: params.replyMessage,
      actionUrl: `support:${params.ticketId}`,
      meta: {
        ticketId: params.ticketId,
        subject: params.subject,
        kind: 'support_reply',
      },
      isRead: false,
    },
  });

  await sendPushToBeauticians({
    beauticianIds: [params.beauticianId],
    title: 'Support Desk Reply',
    body: params.replyMessage.slice(0, 180),
    data: {
      type: 'support_reply',
      ticketId: params.ticketId,
      screen: 'notifications',
    },
  });
}

export async function getEngagementKpis() {
  const now = new Date();
  const [livePopups, totalPopups, pushBroadcasts, scheduledBroadcasts, registeredMerchants, fcmActiveDevices] =
    await Promise.all([
      prisma.inAppPopup.count({
        where: {
          isActive: true,
          startDate: { lte: now },
          endDate: { gte: now },
        },
      }),
      prisma.inAppPopup.count(),
      prisma.pushBroadcast.count({
        where: { status: 'sent' },
      }),
      prisma.pushBroadcast.count({
        where: { status: 'scheduled' },
      }),
      prisma.beautician.count({
        where: { status: 'active' },
      }),
      prisma.deviceToken.count(),
    ]);

  return {
    livePopups,
    totalPopups,
    pushBroadcasts,
    scheduledBroadcasts,
    registeredMerchants,
    fcmActiveDevices,
  };
}

let schedulerStarted = false;

export function startBroadcastScheduler(): void {
  if (schedulerStarted) return;
  schedulerStarted = true;

  const sweepDueBroadcasts = async () => {
    try {
      const due = await prisma.pushBroadcast.findMany({
        where: {
          status: 'scheduled',
          scheduledAt: { lte: new Date() },
        },
        orderBy: { scheduledAt: 'asc' },
        take: 10,
        select: { id: true },
      });

      for (const item of due) {
        await deliverPushBroadcastById(item.id);
      }
    } catch (err) {
      logger.warn({ err }, 'Scheduled push sweep skipped');
    }
  };

  void sweepDueBroadcasts();
  const timer = setInterval(() => {
    void sweepDueBroadcasts();
  }, 25 * 1000);
  timer.unref();
}

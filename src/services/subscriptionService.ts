import { prisma } from '../lib/prisma.js';

export const FREE_PLAN_LIMITS = {
  clients: 20,
  orders: 20,
  gallery: 10,
} as const;

export interface StudioSubscriptionSummary {
  tier: string;
  status: string;
  isPremium: boolean;
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
  limits: {
    clients: number | null;
    orders: number | null;
    gallery: number | null;
  };
  usage: {
    clients: number;
    orders: number;
    gallery: number;
    packages: number;
    reminders: number;
  };
  remaining: {
    clients: number | null;
    orders: number | null;
    gallery: number | null;
  };
}

export function isPaidSubscription(
  tier?: string | null,
  status?: string | null,
  currentPeriodEnd?: Date | string | null
): boolean {
  const normalizedTier = String(tier || 'free').toLowerCase();
  const normalizedStatus = String(status || 'active').toLowerCase();
  const paidTier =
    normalizedTier === 'pro_monthly' ||
    normalizedTier === 'pro_annual' ||
    normalizedTier === 'enterprise';
  const activeStatus = normalizedStatus === 'active' || normalizedStatus === 'trialing';
  if (!paidTier || !activeStatus) return false;
  if (currentPeriodEnd) {
    const endDt = currentPeriodEnd instanceof Date ? currentPeriodEnd : new Date(currentPeriodEnd);
    if (!Number.isNaN(endDt.getTime()) && endDt.getTime() <= Date.now()) {
      return false;
    }
  }
  return true;
}

interface SummaryRow {
  tier: string | null;
  status: string | null;
  current_period_start: Date | null;
  current_period_end: Date | null;
  clients_count: number;
  orders_count: number;
  gallery_count: number;
  packages_count: number;
  reminders_count: number;
}

export class SubscriptionService {
  /**
   * Single-roundtrip PostgreSQL query returning subscription state + all usage counts.
   * Safe both standalone and inside `prisma.$transaction(async (tx) => ...)`.
   */
  static async getStudioSummary(
    beauticianId: string,
    db: Pick<typeof prisma, '$queryRaw'> = prisma
  ): Promise<StudioSubscriptionSummary> {
    const rows = await db.$queryRaw<SummaryRow[]>`
      SELECT
        s.tier::text AS tier,
        s.status::text AS status,
        s.current_period_start,
        s.current_period_end,
        (SELECT COUNT(*)::int FROM clients WHERE beautician_id = ${beauticianId}::uuid) AS clients_count,
        (SELECT COUNT(*)::int FROM bookings WHERE beautician_id = ${beauticianId}::uuid) AS orders_count,
        (SELECT COUNT(*)::int FROM gallery_photos WHERE beautician_id = ${beauticianId}::uuid) AS gallery_count,
        (SELECT COUNT(*)::int FROM service_packages WHERE beautician_id = ${beauticianId}::uuid AND is_active = true) AS packages_count,
        (SELECT COUNT(*)::int FROM reminders WHERE beautician_id = ${beauticianId}::uuid) AS reminders_count
      FROM beauticians b
      LEFT JOIN subscriptions s ON s.beautician_id = b.id
      WHERE b.id = ${beauticianId}::uuid
      LIMIT 1
    `;

    const row = rows[0];
    const tier = row?.tier || 'free';
    const status = row?.status || 'active';
    const periodStart = row?.current_period_start ? new Date(row.current_period_start) : null;
    const periodEnd = row?.current_period_end ? new Date(row.current_period_end) : null;
    const isPremium = isPaidSubscription(tier, status, periodEnd);

    const clientsCount = Number(row?.clients_count || 0);
    const ordersCount = Number(row?.orders_count || 0);
    const galleryCount = Number(row?.gallery_count || 0);
    const packagesCount = Number(row?.packages_count || 0);
    const remindersCount = Number(row?.reminders_count || 0);

    const clientLimit = isPremium ? null : FREE_PLAN_LIMITS.clients;
    const orderLimit = isPremium ? null : FREE_PLAN_LIMITS.orders;
    const galleryLimit = isPremium ? null : FREE_PLAN_LIMITS.gallery;

    return {
      tier,
      status,
      isPremium,
      currentPeriodStart: periodStart ? periodStart.toISOString() : null,
      currentPeriodEnd: periodEnd ? periodEnd.toISOString() : null,
      limits: {
        clients: clientLimit,
        orders: orderLimit,
        gallery: galleryLimit,
      },
      usage: {
        clients: clientsCount,
        orders: ordersCount,
        gallery: galleryCount,
        packages: packagesCount,
        reminders: remindersCount,
      },
      remaining: {
        clients: clientLimit === null ? null : Math.max(0, clientLimit - clientsCount),
        orders: orderLimit === null ? null : Math.max(0, orderLimit - ordersCount),
        gallery: galleryLimit === null ? null : Math.max(0, galleryLimit - galleryCount),
      },
    };
  }
}

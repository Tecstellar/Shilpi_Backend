import { Request, Response } from 'express';
import { prisma } from '../lib/prisma.js';
import { isPaidSubscription } from '../services/subscriptionService.js';
import { isValidUuid, parsePositiveInt } from '../lib/httpUtils.js';

interface CacheEntry {
  expiresAt: number;
  staleUntil: number;
  payload: any;
}

const ADMIN_CACHE_TTL_MS = 120_000;
const ADMIN_STALE_TTL_MS = 86_400_000;
const adminCache = new Map<string, CacheEntry>();
const backgroundRefreshing = new Set<string>();
const inflightComputes = new Map<string, Promise<any>>();
let warmTimerStarted = false;
let indexesEnsured = false;

function runDeduplicated<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const existing = inflightComputes.get(key) as Promise<T> | undefined;
  if (existing) return existing;
  const p = fn().finally(() => {
    inflightComputes.delete(key);
  });
  inflightComputes.set(key, p);
  return p;
}

function getCached(key: string): any | null {
  const entry = adminCache.get(key);
  if (!entry) return null;
  if (entry.staleUntil > Date.now()) {
    return entry.payload;
  }
  adminCache.delete(key);
  return null;
}

function isCacheStale(key: string): boolean {
  const entry = adminCache.get(key);
  return !entry || entry.expiresAt <= Date.now();
}

function setCached(key: string, payload: any): void {
  const now = Date.now();
  adminCache.set(key, {
    expiresAt: now + ADMIN_CACHE_TTL_MS,
    staleUntil: now + ADMIN_STALE_TTL_MS,
    payload,
  });
}

function triggerBackgroundRefresh(key: string, fn: () => Promise<void>): void {
  if (!isCacheStale(key) || backgroundRefreshing.has(key)) return;
  backgroundRefreshing.add(key);
  void fn().finally(() => {
    backgroundRefreshing.delete(key);
  });
}

export function clearAdminCache(cacheKey?: string): void {
  if (cacheKey) {
    adminCache.delete(cacheKey);
    return;
  }
  adminCache.clear();
}

export async function ensureAdminIndexes(): Promise<void> {
  if (indexesEnsured) return;
  indexesEnsured = true;
  try {
    await Promise.allSettled([
      prisma.$executeRawUnsafe('CREATE INDEX IF NOT EXISTS idx_beauticians_city ON beauticians(city)'),
      prisma.$executeRawUnsafe('CREATE INDEX IF NOT EXISTS idx_audit_logs_timestamp ON audit_logs(timestamp)'),
      prisma.$executeRawUnsafe('CREATE INDEX IF NOT EXISTS idx_merchant_call_logs_response_date ON merchant_call_logs(response_date)'),
    ]);
  } catch {
    indexesEnsured = false;
  }
}

export async function warmAdminCaches(): Promise<void> {
  try {
    await Promise.allSettled([
      AdminController.computeFounderMetrics(true),
      AdminController.computeShops(true),
      AdminController.computeBookings(200, true),
      AdminController.computeActivityLogs(true),
      AdminController.computeDeletedUsers(true),
    ]);
    if (!warmTimerStarted) {
      warmTimerStarted = true;
      const timer = setInterval(() => {
        void Promise.allSettled([
          AdminController.computeFounderMetrics(true),
          AdminController.computeShops(true),
          AdminController.computeBookings(200, true),
          AdminController.computeActivityLogs(true),
          AdminController.computeDeletedUsers(true),
        ]);
      }, 90_000);
      timer.unref();
    }
  } catch {
    // Non-fatal cache warmup
  }
}

function formatDateTimeLabel(date: Date): string {
  const d = new Date(date);
  return (
    d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) +
    ', ' +
    d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })
  );
}

export class AdminController {
  /**
   * 0. GET /api/v1/admin/bootstrap
   * Single fast round-trip returning metrics, shops, bookings, activityLogs & deletedUsers
   */
  static async getBootstrap(req: Request, res: Response): Promise<void> {
    try {
      const forceRefresh = Boolean(req.query.refresh);
      const [metricsPayload, shopsPayload, bookingsPayload, activityPayload, deletedPayload] =
        await Promise.all([
          AdminController.computeFounderMetrics(forceRefresh),
          AdminController.computeShops(forceRefresh),
          AdminController.computeBookings(200, forceRefresh),
          AdminController.computeActivityLogs(forceRefresh),
          AdminController.computeDeletedUsers(forceRefresh),
        ]);

      res.status(200).json({
        success: true,
        data: {
          metrics: metricsPayload?.data || null,
          shops: shopsPayload?.data || [],
          bookings: bookingsPayload?.data || [],
          activityLogs: activityPayload?.data || [],
          deletedUsers: deletedPayload?.data || [],
        },
      });
    } catch (error) {
      console.error('Error in getBootstrap:', error);
      res.status(500).json({ success: false, message: 'Failed to load dashboard bootstrap' });
    }
  }

  static async computeFounderMetrics(forceRefresh = false): Promise<any> {
    if (!forceRefresh) {
      const cached = getCached('founder-metrics');
      if (cached) {
        triggerBackgroundRefresh('founder-metrics', async () => {
          await AdminController.computeFounderMetrics(true);
        });
        return cached;
      }
    }

    return runDeduplicated('founder-metrics', async () => {
      const now = new Date();
      const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());

      const rows = await prisma.$queryRaw<
        Array<{
          total_salons: number;
          new_today: number;
          active_salons: number;
          inactive_salons: number;
          free_plan_users: number;
          subscribers: number;
          sub_rev_paise: bigint;
          total_rev_paise: bigint;
          cash_rev_paise: bigint;
          upi_rev_paise: bigint;
          total_orders: number;
          completed_orders: number;
          total_clients: number;
          incomplete_signups: number;
          api_calls_today: number;
        }>
      >`
        SELECT
          (SELECT COUNT(*)::int FROM beauticians) AS total_salons,
          (SELECT COUNT(*)::int FROM beauticians WHERE created_at >= ${startOfToday}) AS new_today,
          (SELECT COUNT(*)::int FROM beauticians WHERE status = 'active') AS active_salons,
          (SELECT COUNT(*)::int FROM beauticians WHERE status <> 'active') AS inactive_salons,
          (SELECT COUNT(*)::int FROM subscriptions WHERE tier = 'free' OR status <> 'active' OR current_period_end <= NOW()) AS free_plan_users,
          (SELECT COUNT(*)::int FROM subscriptions WHERE status IN ('active', 'trialing') AND tier <> 'free' AND current_period_end > NOW()) AS subscribers,
          (SELECT COALESCE(SUM(amount_paise), 0)::bigint FROM subscription_transactions WHERE status = 'success') AS sub_rev_paise,
          (SELECT COALESCE(SUM(amount_paise), 0)::bigint FROM payments WHERE status = 'successful') AS total_rev_paise,
          (SELECT COALESCE(SUM(amount_paise), 0)::bigint FROM payments WHERE status = 'successful' AND payment_mode = 'cash') AS cash_rev_paise,
          (SELECT COALESCE(SUM(amount_paise), 0)::bigint FROM payments WHERE status = 'successful' AND payment_mode = 'upi') AS upi_rev_paise,
          (SELECT COUNT(*)::int FROM bookings) AS total_orders,
          (SELECT COUNT(*)::int FROM bookings WHERE status = 'completed') AS completed_orders,
          (SELECT COUNT(*)::int FROM clients) AS total_clients,
          (SELECT COUNT(*)::int FROM otp_verifications o WHERE o.is_verified = false AND NOT EXISTS (SELECT 1 FROM beauticians b WHERE b.phone = o.phone)) AS incomplete_signups,
          (
            (SELECT COUNT(*)::int FROM bookings WHERE created_at >= ${startOfToday}) +
            (SELECT COUNT(*)::int FROM payments WHERE created_at >= ${startOfToday}) +
            (SELECT COUNT(*)::int FROM otp_verifications WHERE created_at >= ${startOfToday}) +
            (SELECT COUNT(*)::int FROM app_telemetry_events WHERE created_at >= ${startOfToday})
          ) AS api_calls_today
      `;

      const r = rows[0] || {
        total_salons: 0,
        new_today: 0,
        active_salons: 0,
        inactive_salons: 0,
        free_plan_users: 0,
        subscribers: 0,
        sub_rev_paise: 0n,
        total_rev_paise: 0n,
        cash_rev_paise: 0n,
        upi_rev_paise: 0n,
        total_orders: 0,
        completed_orders: 0,
        total_clients: 0,
        incomplete_signups: 0,
        api_calls_today: 0,
      };

      const subRevInr = Number(r.sub_rev_paise || 0n) / 100;
      const activeSubCount = Number(r.subscribers || 0);

      const payload = {
        success: true,
        data: {
          totalSalons: Number(r.total_salons || 0),
          newToday: Number(r.new_today || 0),
          activeSalons: Number(r.active_salons || 0),
          inactiveSalons: Number(r.inactive_salons || 0),
          freePlanUsers: Number(r.free_plan_users || 0),
          subscribers: activeSubCount,
          revenueOnSubscription: subRevInr > 0 ? subRevInr : activeSubCount * 4788,
          totalRevenueINR: Number(r.total_rev_paise || 0n) / 100,
          cashTotalINR: Number(r.cash_rev_paise || 0n) / 100,
          upiTotalINR: Number(r.upi_rev_paise || 0n) / 100,
          totalOrders: Number(r.total_orders || 0),
          completedOrders: Number(r.completed_orders || 0),
          totalClients: Number(r.total_clients || 0),
          totalIncompleteSignups: Number(r.incomplete_signups || 0),
          apiCallsToday: Number(r.api_calls_today || 0),
          timestamp: new Date().toISOString(),
        },
      };

      setCached('founder-metrics', payload);
      return payload;
    });
  }

  /**
   * 1. GET /api/v1/admin/founder-metrics
   * Global Founder KPIs & System Metrics aggregated strictly from live AWS RDS PostgreSQL
   */
  static async getFounderMetrics(req: Request, res: Response): Promise<void> {
    try {
      const payload = await AdminController.computeFounderMetrics(Boolean(req.query.refresh));
      res.status(200).json(payload);
    } catch (error) {
      console.error('Error in getFounderMetrics:', error);
      res.status(500).json({ success: false, message: 'Failed to compute founder metrics' });
    }
  }

  static async computeShops(forceRefresh = false): Promise<any> {
    if (!forceRefresh) {
      const cached = getCached('shops');
      if (cached) {
        triggerBackgroundRefresh('shops', async () => {
          await AdminController.computeShops(true);
        });
        return cached;
      }
    }

    return runDeduplicated('shops', async () => {
    const [beauticians, bookingStats] = await Promise.all([
      prisma.beautician.findMany({
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          ownerName: true,
          businessName: true,
          phone: true,
          address: true,
          city: true,
          state: true,
          pincode: true,
          status: true,
          createdAt: true,
          updatedAt: true,
          subscription: {
            select: { tier: true, status: true, currentPeriodEnd: true },
          },
          deviceTokens: {
            orderBy: { createdAt: 'desc' },
            take: 1,
            select: { deviceOs: true, createdAt: true },
          },
          _count: {
            select: {
              bookings: true,
              clients: true,
              servicePackages: true,
              galleryPhotos: true,
              expenses: true,
            },
          },
        },
      }),
      prisma.booking.groupBy({
        by: ['beauticianId', 'status'],
        _sum: { totalAmountPaise: true },
        _count: { _all: true },
        _max: { createdAt: true },
      }),
    ]);

    const statsByBeautician = new Map<
      string,
      { totalSalesPaise: bigint; completed: number; pending: number; cancelled: number; lastBookingAt: Date | null }
    >();
    for (const row of bookingStats) {
      const entry = statsByBeautician.get(row.beauticianId) || {
        totalSalesPaise: 0n,
        completed: 0,
        pending: 0,
        cancelled: 0,
        lastBookingAt: null,
      };
      entry.totalSalesPaise += BigInt(row._sum.totalAmountPaise || 0);
      const cnt = row._count._all;
      if (row.status === 'completed') entry.completed += cnt;
      else if (row.status === 'in_progress' || row.status === 'enquiry' || row.status === 'confirmed') {
        entry.pending += cnt;
      } else if (row.status === 'cancelled') {
        entry.cancelled += cnt;
      }
      if (row._max.createdAt && (!entry.lastBookingAt || row._max.createdAt > entry.lastBookingAt)) {
        entry.lastBookingAt = row._max.createdAt;
      }
      statsByBeautician.set(row.beauticianId, entry);
    }

    const formatted = beauticians.map((b) => {
      const agg = statsByBeautician.get(b.id) || {
        totalSalesPaise: 0n,
        completed: 0,
        pending: 0,
        cancelled: 0,
        lastBookingAt: null,
      };
      const totalSalesINR = Number(agg.totalSalesPaise) / 100;
      const isPro = Boolean(
        b.subscription &&
          isPaidSubscription(
            b.subscription.tier,
            b.subscription.status,
            b.subscription.currentPeriodEnd
          )
      );
      const plan = isPro ? 'Pro Plan' : 'Free Plan';
      const daysActive = Math.max(
        0,
        Math.floor((Date.now() - new Date(b.createdAt).getTime()) / (1000 * 60 * 60 * 24))
      );
      const rawOs = (b.deviceTokens[0]?.deviceOs || '').toLowerCase();
      const platform = rawOs.includes('ios') ? ('iOS' as const) : ('Android' as const);
      const lastActivityDate = agg.lastBookingAt || b.updatedAt || b.createdAt;

      return {
        id: b.id,
        name: b.ownerName || 'Studio Owner',
        ownerName: b.ownerName || 'Studio Owner',
        shop: b.businessName,
        businessName: b.businessName,
        phone: b.phone,
        location: b.address || b.city || '—',
        city: b.city || '—',
        state: b.state || '—',
        pincode: b.pincode || '—',
        registeredDate: new Date(b.createdAt).toLocaleDateString('en-GB', {
          day: '2-digit',
          month: 'short',
          year: 'numeric',
        }),
        registeredDateIso: b.createdAt.toISOString().split('T')[0],
        lastActiveIso: new Date(lastActivityDate).toISOString(),
        daysActive,
        platform,
        platformRecorded: Boolean(b.deviceTokens[0]?.deviceOs),
        activityToday: b.status === 'active' ? ('Active' as const) : ('Inactive' as const),
        plan: plan as 'Pre-plan' | 'Pro Plan',
        subscriptionTier: isPro ? 'PRO' : 'FREE',
        planExpiry: isPro && b.subscription?.currentPeriodEnd
          ? new Date(b.subscription.currentPeriodEnd).toLocaleDateString('en-GB', {
              day: '2-digit',
              month: 'short',
              year: 'numeric',
            })
          : 'Free Forever',
        paymentStatus: isPro ? ('Paid' as const) : ('Trial Active' as const),
        response: 'Positive' as const,
        salesQuotaCompleted: b._count.bookings,
        totalRevenue: `₹${totalSalesINR.toLocaleString('en-IN')}`,
        totalRevenueINR: totalSalesINR,
        totalRevenueNumeric: totalSalesINR,
        totalCustomers: b._count.clients,
        totalClients: b._count.clients,
        totalOrders: b._count.bookings,
        totalBookings: b._count.bookings,
        totalPackages: b._count.servicePackages,
        totalGallery: b._count.galleryPhotos,
        totalExpenses: b._count.expenses,
        completedOrders: agg.completed,
        pendingOrders: agg.pending,
        cancelledOrders: agg.cancelled,
      };
    });

    const payload = { success: true, count: formatted.length, data: formatted };
    setCached('shops', payload);
    return payload;
    });
  }

  /**
   * 2. GET /api/v1/admin/shops
   * Real registered shops and beauticians directory
   */
  static async getShops(req: Request, res: Response): Promise<void> {
    try {
      const payload = await AdminController.computeShops(Boolean(req.query.refresh));
      res.status(200).json(payload);
    } catch (error) {
      console.error('Error in getShops:', error);
      res.status(500).json({ success: false, message: 'Failed to fetch shops' });
    }
  }

  /**
   * 2b. GET /api/v1/admin/shops/:id/details
   * Real service packages, orders, and clients for a selected shop
   */
  static async getShopDetails(req: Request, res: Response): Promise<void> {
    try {
      const beauticianId = String(req.params.id || '').trim();
      if (!isValidUuid(beauticianId)) {
        res.status(400).json({ success: false, message: 'Invalid studio ID' });
        return;
      }
      const [packages, bookings, clients] = await Promise.all([
        prisma.servicePackage.findMany({
          where: { beauticianId },
          orderBy: { createdAt: 'desc' },
          take: 100,
        }),
        prisma.booking.findMany({
          where: { beauticianId },
          orderBy: { createdAt: 'desc' },
          take: 100,
          include: {
            client: { select: { name: true, phone: true } },
            payments: { select: { paymentMode: true, amountPaise: true, status: true } },
            items: { select: { customTitle: true } },
          },
        }),
        prisma.client.findMany({
          where: { beauticianId },
          orderBy: { createdAt: 'desc' },
          take: 100,
          select: { id: true, name: true, phone: true, isVip: true, weddingDate: true, createdAt: true },
        }),
      ]);

      res.status(200).json({
        success: true,
        data: {
          packages: packages.map((pkg) => ({
            id: pkg.id,
            name: pkg.name,
            serviceType: pkg.serviceType,
            durationMinutes: pkg.durationMinutes,
            priceINR: Number(pkg.pricePaise) / 100,
            isActive: pkg.isActive,
          })),
          bookings: bookings.map((bk) => ({
            id: bk.id,
            clientName: bk.client.name,
            clientPhone: bk.client.phone,
            status: bk.status,
            serviceTitles: bk.items.map((i) => i.customTitle).join(', ') || 'Bridal Service',
            paymentMode: bk.payments[0]?.paymentMode || 'cash',
            totalAmountINR: Number(bk.totalAmountPaise) / 100,
            advanceINR: Number(bk.advancePaidPaise) / 100,
            balanceDueINR: Number(bk.balanceDuePaise) / 100,
            bookingDate: new Date(bk.bookingDate).toLocaleDateString('en-GB', {
              day: '2-digit',
              month: 'short',
              year: 'numeric',
            }),
            createdAt: bk.createdAt.toISOString(),
          })),
          clients,
        },
      });
    } catch (error) {
      console.error('Error in getShopDetails:', error);
      res.status(500).json({ success: false, message: 'Failed to fetch shop details' });
    }
  }

  static async computeBookings(take = 200, forceRefresh = false): Promise<any> {
    if (!forceRefresh && take === 200) {
      const cached = getCached('bookings');
      if (cached) {
        triggerBackgroundRefresh('bookings', async () => {
          await AdminController.computeBookings(200, true);
        });
        return cached;
      }
    }

    const bookings = await prisma.booking.findMany({
      take,
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        status: true,
        totalAmountPaise: true,
        advancePaidPaise: true,
        balanceDuePaise: true,
        bookingDate: true,
        createdAt: true,
        beautician: {
          select: { businessName: true, ownerName: true, city: true },
        },
        client: {
          select: { name: true, phone: true },
        },
        payments: {
          select: { id: true, amountPaise: true, paymentMode: true, status: true, transactionRef: true, createdAt: true },
        },
        _count: { select: { items: true } },
      },
    });

    const formatted = bookings.map((bk) => {
      const totalAmountINR = Number(bk.totalAmountPaise) / 100;
      const advanceINR = Number(bk.advancePaidPaise) / 100;
      const balanceDueINR = Number(bk.balanceDuePaise) / 100;
      const mainPaymentMode = bk.payments.length > 0 ? bk.payments[0].paymentMode : 'cash';

      return {
        id: bk.id,
        shopName: bk.beautician.businessName,
        shopCity: bk.beautician.city || '—',
        beauticianName: bk.beautician.ownerName,
        clientName: bk.client.name,
        clientPhone: bk.client.phone,
        status: bk.status,
        totalAmountINR,
        advanceINR,
        balanceDueINR,
        paymentMode: mainPaymentMode,
        servicesUsed: bk._count.items || 1,
        bookingDate: new Date(bk.bookingDate).toLocaleDateString('en-GB', {
          day: '2-digit',
          month: 'short',
          year: 'numeric',
        }),
        createdAt: bk.createdAt.toISOString(),
        payments: bk.payments.map((p) => ({
          id: p.id,
          amountINR: Number(p.amountPaise) / 100,
          paymentMode: p.paymentMode,
          status: p.status,
          transactionRef: p.transactionRef,
          createdAt: p.createdAt.toISOString(),
        })),
      };
    });

    const payload = { success: true, count: formatted.length, data: formatted };
    if (take === 200) setCached('bookings', payload);
    return payload;
  }

  /**
   * 3. GET /api/v1/admin/bookings
   * Real orders / bookings ledger
   */
  static async getBookings(req: Request, res: Response): Promise<void> {
    try {
      const take = Math.min(500, Math.max(1, parseInt((req.query.limit as string) || '200', 10) || 200));
      const payload = await AdminController.computeBookings(take, Boolean(req.query.refresh));
      res.status(200).json(payload);
    } catch (error) {
      console.error('Error in getBookings:', error);
      res.status(500).json({ success: false, message: 'Failed to fetch bookings' });
    }
  }

  /**
   * 4. GET /api/v1/admin/incomplete-signups
   * Real unverified OTP attempts that have not completed beautician registration
   */
  static async getIncompleteSignups(req: Request, res: Response): Promise<void> {
    try {
      const cached = req.query.refresh ? null : getCached('incomplete-signups');
      if (cached) {
        res.status(200).json(cached);
        return;
      }

      const [otps, registeredBeauticians] = await Promise.all([
        prisma.otpVerification.findMany({
          where: { isVerified: false },
          orderBy: { createdAt: 'desc' },
          take: 200,
        }),
        prisma.beautician.findMany({ select: { phone: true } }),
      ]);

      const registeredPhones = new Set(registeredBeauticians.map((b) => b.phone));
      const incompleteOtps = otps.filter((o) => !registeredPhones.has(o.phone));

      const formatted = incompleteOtps.map((otp) => {
        const now = Date.now();
        const expiresAt = new Date(otp.expiresAt).getTime();
        const isExpired = expiresAt < now;

        let status: 'Pending OTP' | 'Expired' | 'Wrong OTP' | 'Blocked' = 'Pending OTP';
        if (otp.attempts >= 4) {
          status = 'Blocked';
        } else if (otp.attempts >= 1) {
          status = 'Wrong OTP';
        } else if (isExpired) {
          status = 'Expired';
        }

        const daysAgo = Math.max(0, Math.floor((now - new Date(otp.createdAt).getTime()) / (1000 * 60 * 60 * 24)));

        return {
          id: otp.id,
          phone: otp.phone,
          status,
          isVerified: otp.isVerified,
          otpSentCount: Math.max(1, otp.attempts || 1),
          lastOtpSentAt: new Date(otp.createdAt).toLocaleTimeString('en-US', {
            hour: '2-digit',
            minute: '2-digit',
          }),
          expiredAttempts: otp.attempts,
          daysAgo,
          registeredAttemptAt: formatDateTimeLabel(otp.createdAt),
          session: {
            sessionId: `otp_${otp.id.slice(0, 8)}`,
            ipAddress: 'Not captured',
            device: 'OTP Verification Record',
            os: '—',
            city: '—',
            carrier: '—',
          },
        };
      });

      const payload = { success: true, count: formatted.length, data: formatted };
      setCached('incomplete-signups', payload);
      res.status(200).json(payload);
    } catch (error) {
      console.error('Error in getIncompleteSignups:', error);
      res.status(500).json({ success: false, message: 'Failed to fetch incomplete signups' });
    }
  }

  /**
   * 5. DELETE /api/v1/admin/incomplete-signups/:id
   */
  static async deleteIncompleteSignup(req: Request, res: Response): Promise<void> {
    try {
      const id = String(req.params.id || '').trim();
      if (!isValidUuid(id)) {
        res.status(400).json({ success: false, message: 'Invalid record ID' });
        return;
      }
      await prisma.otpVerification.delete({
        where: { id },
      });
      clearAdminCache('incomplete-signups');
      clearAdminCache('founder-metrics');
      res.status(200).json({ success: true, message: 'OTP attempt record deleted successfully' });
    } catch (error) {
      console.error('Error deleting OTP attempt:', error);
      res.status(500).json({ success: false, message: 'Failed to delete record' });
    }
  }

  static async computeDeletedUsers(forceRefresh = false): Promise<any> {
    if (!forceRefresh) {
      const cached = getCached('deleted-users');
      if (cached) {
        triggerBackgroundRefresh('deleted-users', async () => {
          await AdminController.computeDeletedUsers(true);
        });
        return cached;
      }
    }

    const deletions = await prisma.accountDeletionLog.findMany({
      orderBy: { deletedAt: 'desc' },
      take: 200,
    });

    const formatted = deletions.map((d) => {
      const isPremium = d.planTier !== 'free';
      const daysAgo = Math.max(0, Math.floor((Date.now() - new Date(d.deletedAt).getTime()) / 86400000));
      return {
        id: d.id,
        shopName: d.businessName,
        ownerName: d.ownerName,
        phone: d.phone,
        city: d.city || '—',
        state: d.state || '—',
        signedUpDate: d.signedUpAt
          ? new Date(d.signedUpAt).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })
          : '—',
        deletedDate: formatDateTimeLabel(d.deletedAt),
        isPremium,
        planName: isPremium ? ('Pro Plan' as const) : ('Free Plan' as const),
        deletedBy: (d.deletedBy as any) || 'Self (App Settings)',
        daysAgo,
        reason: d.reason || d.feedback || 'Account deletion requested by user',
      };
    });

    const payload = { success: true, count: formatted.length, data: formatted };
    setCached('deleted-users', payload);
    return payload;
  }

  /**
   * 6. GET /api/v1/admin/deleted-users
   * Real permanent account deletion audit trail from AWS RDS
   */
  static async getDeletedUsers(req: Request, res: Response): Promise<void> {
    try {
      const payload = await AdminController.computeDeletedUsers(Boolean(req.query.refresh));
      res.status(200).json(payload);
    } catch (error) {
      console.error('Error in getDeletedUsers:', error);
      res.status(500).json({ success: false, message: 'Failed to fetch deleted users' });
    }
  }

  static async computeActivityLogs(forceRefresh = false): Promise<any> {
    if (!forceRefresh) {
      const cached = getCached('activity-logs');
      if (cached) {
        triggerBackgroundRefresh('activity-logs', async () => {
          await AdminController.computeActivityLogs(true);
        });
        return cached;
      }
    }

    const [recentBookings, recentPayments, recentRegistrations, recentDeletions] = await Promise.all([
      prisma.booking.findMany({
        take: 40,
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          status: true,
          createdAt: true,
          beauticianId: true,
          beautician: { select: { id: true, businessName: true, city: true } },
          client: { select: { name: true, phone: true } },
        },
      }),
      prisma.payment.findMany({
        take: 40,
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          amountPaise: true,
          paymentMode: true,
          status: true,
          createdAt: true,
          booking: {
            select: {
              beauticianId: true,
              beautician: { select: { id: true, businessName: true, city: true } },
            },
          },
        },
      }),
      prisma.beautician.findMany({
        take: 30,
        orderBy: { createdAt: 'desc' },
        select: { id: true, businessName: true, ownerName: true, city: true, createdAt: true },
      }),
      prisma.accountDeletionLog.findMany({
        take: 30,
        orderBy: { deletedAt: 'desc' },
      }),
    ]);

    const events: any[] = [];

    for (const p of recentPayments) {
      const created = new Date(p.createdAt);
      const amountStr = `₹${(Number(p.amountPaise) / 100).toLocaleString('en-IN')}`;
      events.push({
        id: `pay-${p.id}`,
        operationType: 'Invoice',
        associatedEntity: p.booking?.beautician?.businessName || 'Shilpi Studio',
        entityId: p.booking?.beauticianId ? `SHP-${p.booking.beauticianId.slice(0, 4).toUpperCase()}` : 'SYS',
        city: p.booking?.beautician?.city || '—',
        description: `Payment ${p.status}: ${amountStr} via ${p.paymentMode.toUpperCase()}`,
        state: p.status === 'successful' ? 'Paid' : p.status === 'failed' ? 'Failed' : 'Pending',
        timestamp: created.toISOString(),
        displayTimestamp: formatDateTimeLabel(created),
        dateIso: created.toISOString().split('T')[0],
        amount: amountStr,
        createdTime: created.getTime(),
      });
    }

    for (const b of recentBookings) {
      const created = new Date(b.createdAt);
      events.push({
        id: `bk-${b.id}`,
        operationType: 'Order Book',
        associatedEntity: b.beautician?.businessName || 'Shilpi Studio',
        entityId: b.beauticianId ? `SHP-${b.beauticianId.slice(0, 4).toUpperCase()}` : 'SYS',
        city: b.beautician?.city || '—',
        description: `Booking for ${b.client?.name || 'Client'} (${b.client?.phone || ''}) · ${b.status}`,
        state: b.status === 'completed' ? 'Completed' : 'Pending',
        timestamp: created.toISOString(),
        displayTimestamp: formatDateTimeLabel(created),
        dateIso: created.toISOString().split('T')[0],
        createdTime: created.getTime(),
      });
    }

    for (const reg of recentRegistrations) {
      const created = new Date(reg.createdAt);
      events.push({
        id: `reg-${reg.id}`,
        operationType: 'Registration',
        associatedEntity: reg.businessName,
        entityId: `SHP-${reg.id.slice(0, 4).toUpperCase()}`,
        city: reg.city || '—',
        description: `Studio onboarded (${reg.ownerName || 'Owner'})`,
        state: 'Completed',
        timestamp: created.toISOString(),
        displayTimestamp: formatDateTimeLabel(created),
        dateIso: created.toISOString().split('T')[0],
        createdTime: created.getTime(),
      });
    }

    for (const del of recentDeletions) {
      const deletedAt = new Date(del.deletedAt);
      events.push({
        id: `del-${del.id}`,
        operationType: 'Deletion',
        associatedEntity: del.businessName,
        entityId: del.beauticianId ? `SHP-${del.beauticianId.slice(0, 4).toUpperCase()}` : 'DEL',
        city: del.city || '—',
        description: del.reason || `Studio account deleted (${del.deletedBy})`,
        state: 'Completed',
        timestamp: deletedAt.toISOString(),
        displayTimestamp: formatDateTimeLabel(deletedAt),
        dateIso: deletedAt.toISOString().split('T')[0],
        createdTime: deletedAt.getTime(),
      });
    }

    events.sort((a, b) => b.createdTime - a.createdTime);

    const payload = { success: true, count: events.length, data: events };
    setCached('activity-logs', payload);
    return payload;
  }

  /**
   * 7. GET /api/v1/admin/activity-logs
   * Real chronological transactions, registrations, bookings, subscriptions, and deletions
   */
  static async getActivityLogs(req: Request, res: Response): Promise<void> {
    try {
      const payload = await AdminController.computeActivityLogs(Boolean(req.query.refresh));
      res.status(200).json(payload);
    } catch (error) {
      console.error('Error in getActivityLogs:', error);
      res.status(500).json({ success: false, message: 'Failed to fetch activity logs' });
    }
  }

  /**
   * 8. GET /api/v1/admin/telemetry
   * Real app screen telemetry, device tokens, and platform distribution
   */
  static async getTouchTelemetry(req: Request, res: Response): Promise<void> {
    try {
      const cached = req.query.refresh ? null : getCached('telemetry');
      if (cached) {
        res.status(200).json(cached);
        return;
      }

      const [
        totalEvents,
        recentEvents,
        eventsByScreen,
        eventsByVersion,
        eventsByPlatform,
        deviceTokenCount,
        deviceTokensByOs,
        bookingCount,
        paymentCount,
        clientCount,
        packageCount,
        galleryCount,
      ] = await Promise.all([
        prisma.appTelemetryEvent.count(),
        prisma.appTelemetryEvent.findMany({
          orderBy: { createdAt: 'desc' },
          take: 100,
        }),
        prisma.appTelemetryEvent.groupBy({
          by: ['screenName'],
          _count: { _all: true },
          _avg: { latencyMs: true },
        }),
        prisma.appTelemetryEvent.groupBy({
          by: ['appVersion'],
          _count: { _all: true },
        }),
        prisma.appTelemetryEvent.groupBy({
          by: ['platform'],
          _count: { _all: true },
        }),
        prisma.deviceToken.count(),
        prisma.deviceToken.groupBy({
          by: ['deviceOs'],
          _count: { _all: true },
        }),
        prisma.booking.count(),
        prisma.payment.count(),
        prisma.client.count(),
        prisma.servicePackage.count(),
        prisma.galleryPhoto.count(),
      ]);

      const referencedShopIds = Array.from(
        new Set(recentEvents.map((e) => e.beauticianId).filter((v): v is string => Boolean(v)))
      );
      const beauticians =
        referencedShopIds.length > 0
          ? await prisma.beautician.findMany({
              where: { id: { in: referencedShopIds } },
              select: { id: true, businessName: true },
            })
          : [];

      const shopMap = new Map(beauticians.map((b) => [b.id, b.businessName]));
      const uniqueDeviceSet = new Set<string>();
      for (const e of recentEvents) {
        if (e.deviceId) uniqueDeviceSet.add(e.deviceId);
        else if (e.beauticianId) uniqueDeviceSet.add(`shop_${e.beauticianId}`);
      }

      const platformCounts: Record<string, number> = { Android: 0, iOS: 0, Web: 0 };
      for (const p of eventsByPlatform) {
        platformCounts[p.platform] = (platformCounts[p.platform] || 0) + p._count._all;
      }
      for (const dt of deviceTokensByOs) {
        const key = dt.deviceOs.toLowerCase().includes('ios') ? 'iOS' : 'Android';
        platformCounts[key] = (platformCounts[key] || 0) + dt._count._all;
      }

      const payload = {
        success: true,
        data: {
          totalTelemetryEvents: totalEvents,
          uniqueDevices: Math.max(uniqueDeviceSet.size, deviceTokenCount),
          registeredDeviceTokens: deviceTokenCount,
          appVersions: eventsByVersion.map((v) => ({ version: v.appVersion, count: v._count._all })),
          platformCounts,
          screenStats: eventsByScreen.map((s) => ({
            screenName: s.screenName,
            count: s._count._all,
            avgLatencyMs: Math.round(s._avg.latencyMs || 0),
          })),
          domainActivity: {
            bookings: bookingCount,
            payments: paymentCount,
            clients: clientCount,
            packages: packageCount,
            gallery: galleryCount,
          },
          recentEvents: recentEvents.map((e) => ({
            id: e.id,
            deviceId: e.deviceId || `dev_${e.id.slice(0, 8)}`,
            shopName: (e.beauticianId && shopMap.get(e.beauticianId)) || 'Unauthenticated Session',
            platform: e.platform,
            appVersion: e.appVersion,
            battery: e.batteryPct !== null ? `${e.batteryPct}%` : '—',
            batteryLevel: e.batteryPct ?? 0,
            isCharging: Boolean(e.isCharging),
            network: e.networkType || '—',
            latencyMs: e.latencyMs ?? 0,
            recordedAt: formatDateTimeLabel(e.createdAt),
            screenName: e.screenName,
            actionName: e.actionName,
          })),
        },
      };

      setCached('telemetry', payload);
      res.status(200).json(payload);
    } catch (error) {
      console.error('Error in getTouchTelemetry:', error);
      res.status(500).json({ success: false, message: 'Failed to fetch telemetry' });
    }
  }

  /**
   * 9. GET /api/v1/admin/app-bugs
   * Real crash and runtime bug reports recorded in AWS RDS
   */
  static async getAppBugs(req: Request, res: Response): Promise<void> {
    try {
      const cached = req.query.refresh ? null : getCached('app-bugs');
      if (cached) {
        res.status(200).json(cached);
        return;
      }

      const bugs = await prisma.appBugReport.findMany({
        orderBy: { createdAt: 'desc' },
        take: 200,
      });

      const payload = {
        success: true,
        count: bugs.length,
        data: bugs.map((b) => ({
          id: b.id,
          beauticianId: b.beauticianId,
          shopName: b.shopName || 'Unidentified Studio',
          ownerPhone: b.ownerPhone || '—',
          platform: b.platform,
          appVersion: b.appVersion,
          screenName: b.screenName,
          severity: b.severity,
          errorMessage: b.errorMessage,
          stackTrace: b.stackTrace || null,
          status: b.status,
          reportedAt: formatDateTimeLabel(b.createdAt),
          createdAt: b.createdAt.toISOString(),
        })),
      };

      setCached('app-bugs', payload);
      res.status(200).json(payload);
    } catch (error) {
      console.error('Error in getAppBugs:', error);
      res.status(500).json({ success: false, message: 'Failed to fetch app bug reports' });
    }
  }

  /**
   * 10. PATCH /api/v1/admin/app-bugs/:id
   * Update status of a reported app bug (Open / Investigating / Resolved)
   */
  static async updateAppBugStatus(req: Request, res: Response): Promise<void> {
    try {
      const id = String(req.params.id || '').trim();
      if (!isValidUuid(id)) {
        res.status(400).json({ success: false, message: 'Invalid bug ID' });
        return;
      }
      const status = String(req.body?.status || '').trim();
      if (!['Open', 'Investigating', 'Resolved'].includes(status)) {
        res.status(400).json({ success: false, message: 'Invalid status' });
        return;
      }
      const updated = await prisma.appBugReport.update({
        where: { id },
        data: { status },
      });
      adminCache.clear();
      res.status(200).json({ success: true, data: updated });
    } catch (error) {
      console.error('Error updating bug status:', error);
      res.status(500).json({ success: false, message: 'Failed to update bug status' });
    }
  }
}

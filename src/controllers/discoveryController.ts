import { Request, Response } from 'express';
import { prisma } from '../lib/prisma.js';
import { logger } from '../lib/logger.js';
import { isPaidSubscription } from '../services/subscriptionService.js';
import { parsePositiveInt } from '../lib/httpUtils.js';

// Coordinates lookup for Tamil Nadu & Indian regions
const CITY_COORDS: Record<string, { lat: number; lng: number }> = {
  'coimbatore': { lat: 11.0168, lng: 76.9558 },
  'kalugumalai': { lat: 9.1447, lng: 77.7081 },
  'kovilpatti': { lat: 9.1724, lng: 77.8687 },
  'tirunelveli': { lat: 8.7139, lng: 77.7567 },
  'madurai': { lat: 9.9252, lng: 78.1198 },
  'chennai': { lat: 13.0827, lng: 80.2707 },
  'salem': { lat: 11.6643, lng: 78.1460 },
  'trichy': { lat: 10.7905, lng: 78.7047 },
  'tiruchirappalli': { lat: 10.7905, lng: 78.7047 },
  'erode': { lat: 11.3410, lng: 77.7172 },
  'tiruppur': { lat: 11.1085, lng: 77.3411 },
  'bengaluru': { lat: 12.9716, lng: 77.5946 },
  'bangalore': { lat: 12.9716, lng: 77.5946 },
};

function haversineDistanceKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371; // Earth radius in KM
  const dLat = (lat2 - lat1) * (Math.PI / 180);
  const dLon = (lon2 - lon1) * (Math.PI / 180);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * (Math.PI / 180)) * Math.cos(lat2 * (Math.PI / 180)) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return parseFloat((R * c).toFixed(1));
}

const DISCOVERY_CACHE_TTL_MS = 30_000;
const DISCOVERY_CACHE_MAX_ENTRIES = 200;
const discoveryCache = new Map<string, { expiresAt: number; payload: any }>();

export function clearDiscoveryCache(): void {
  discoveryCache.clear();
}

function setBoundedDiscoveryCache(key: string, payload: any): void {
  if (!discoveryCache.has(key) && discoveryCache.size >= DISCOVERY_CACHE_MAX_ENTRIES) {
    const oldest = discoveryCache.keys().next().value;
    if (oldest !== undefined) discoveryCache.delete(oldest);
  }
  discoveryCache.set(key, {
    expiresAt: Date.now() + DISCOVERY_CACHE_TTL_MS,
    payload,
  });
}

export class DiscoveryController {
  /**
   * Lightweight summary endpoint for home/client initial load.
   * Returns only top 8 active studios and available profession categories.
   */
  static async getSummary(req: Request, res: Response): Promise<void> {
    return DiscoveryController.runDiscovery(req, res, {
      limit: typeof req.query.limit === 'string' ? req.query.limit : '8',
      pageSize: typeof req.query.pageSize === 'string' ? req.query.pageSize : '8',
      section: typeof req.query.section === 'string' ? req.query.section : 'top',
    });
  }

  static async getNearestBeauticians(req: Request, res: Response): Promise<void> {
    return DiscoveryController.runDiscovery(req, res, {});
  }

  /**
   * Public discovery endpoint for customers to find beauticians with
   * advanced filtering, 50km radius nearby search, dynamic top rankings,
   * profession categories, and pagination.
   */
  private static async runDiscovery(
    req: Request,
    res: Response,
    overrides: { limit?: string; pageSize?: string; section?: string }
  ): Promise<void> {
    try {
      const hasAuth = Boolean(req.headers.authorization);
      const cacheKey = `${req.originalUrl}|${req.headers.origin || ''}`;
      if (!hasAuth) {
        const cached = discoveryCache.get(cacheKey);
        if (cached && cached.expiresAt > Date.now()) {
          res.setHeader('Vary', 'Origin');
          res.setHeader('Cache-Control', 'public, max-age=30, stale-while-revalidate=60');
          res.status(200).json(cached.payload);
          return;
        }
        if (cached) discoveryCache.delete(cacheKey);
      }

      const searchPincode = typeof req.query.pincode === 'string' ? req.query.pincode.trim() : '';
      const searchCity = typeof req.query.city === 'string' ? req.query.city.trim().toLowerCase() : '';
      const section = (overrides.section || (typeof req.query.section === 'string' ? req.query.section : 'nearby'))
        .trim()
        .toLowerCase();
      const category = typeof req.query.category === 'string' ? req.query.category.trim() : 'All';
      const profession = typeof req.query.profession === 'string' ? req.query.profession.trim() : '';
      const rankingCriteria = typeof req.query.rankingCriteria === 'string' ? req.query.rankingCriteria.trim().toLowerCase() : 'combined';
      const subscription = typeof req.query.subscription === 'string' ? req.query.subscription.trim().toLowerCase() : 'all';
      const sortBy = typeof req.query.sortBy === 'string' ? req.query.sortBy.trim().toLowerCase() : '';
      const search = typeof req.query.search === 'string' ? req.query.search.trim().toLowerCase() : '';

      // Distance radius filter (e.g. 5, 10, 25, 50, or default 50 for nearby section)
      const parsedRadius = req.query.radiusKm ? Number.parseFloat(String(req.query.radiusKm)) : Number.NaN;
      let radiusKm = Number.isFinite(parsedRadius) && parsedRadius > 0 ? parsedRadius : undefined;
      if (section === 'nearby' && radiusKm === undefined) {
        radiusKm = 50;
      }

      // Ranking limit (e.g. top_5, top_10, top_20, top_50, top_100, all)
      const rawLimit = overrides.limit || (typeof req.query.limit === 'string' ? req.query.limit : undefined);
      const limitParam = rawLimit ? rawLimit.toLowerCase().replace('top_', '') : undefined;
      const parsedRankingLimit = limitParam && limitParam !== 'all' ? Number.parseInt(limitParam, 10) : Number.NaN;
      const rankingLimit = Number.isFinite(parsedRankingLimit) && parsedRankingLimit > 0
        ? parsedRankingLimit
        : req.query.topFive === 'true'
        ? 5
        : undefined;

      // Pagination
      const page = parsePositiveInt(req.query.page, 1, 1, 10_000);
      const pageSize = parsePositiveInt(overrides.pageSize ?? req.query.pageSize, 20, 1, 100);

      // Customer coordinates resolution
      const parsedLat = req.query.lat ? Number.parseFloat(String(req.query.lat)) : Number.NaN;
      const parsedLng = req.query.lng ? Number.parseFloat(String(req.query.lng)) : Number.NaN;
      let customerLat = Number.isFinite(parsedLat) ? parsedLat : undefined;
      let customerLng = Number.isFinite(parsedLng) ? parsedLng : undefined;

      if (customerLat === undefined || customerLng === undefined) {
        const cityKey = searchCity || (searchPincode === '628552' ? 'kalugumalai' : 'coimbatore');
        const fallbackCoords = CITY_COORDS[cityKey] || { lat: 11.0168, lng: 76.9558 };
        customerLat = fallbackCoords.lat;
        customerLng = fallbackCoords.lng;
      }

      // Fetch active beauticians with bounded selections & aggregated completed booking counts
      const [beauticians, bookingCounts]: [any[], any[]] = await Promise.all([
        (prisma as any).beautician.findMany({
          where: {
            status: 'active',
          },
          select: {
            id: true,
            businessName: true,
            ownerName: true,
            phone: true,
            city: true,
            address: true,
            pincode: true,
            profilePhotoUrl: true,
            businessTypes: true,
            experienceYears: true,
            latitude: true,
            longitude: true,
            instagramHandle: true,
            createdAt: true,
            subscription: {
              select: { tier: true, status: true, currentPeriodEnd: true },
            },
            servicePackages: {
              where: { isActive: true },
              select: { id: true, name: true, pricePaise: true, serviceType: true },
              take: 8,
            },
          },
          orderBy: {
            createdAt: 'desc',
          },
        }),
        prisma.booking.groupBy({
          by: ['beauticianId'],
          where: { status: { in: ['completed', 'confirmed'] } },
          _count: { _all: true },
        }),
      ]);

      const completedCountMap = new Map<string, number>();
      for (const row of bookingCounts) {
        completedCountMap.set(row.beauticianId, row._count._all);
      }

      // Extract all unique registered professions across all active beauticians
      const professionSet = new Set<string>();
      professionSet.add('All Beauticians');
      beauticians.forEach((b: any) => {
        if (Array.isArray(b.businessTypes)) {
          b.businessTypes.forEach((bt: string) => {
            if (bt && typeof bt === 'string') {
              professionSet.add(bt.trim());
            }
          });
        }
        if (Array.isArray(b.servicePackages)) {
          b.servicePackages.forEach((pkg: any) => {
            if (pkg.serviceType && typeof pkg.serviceType === 'string') {
              professionSet.add(pkg.serviceType.trim());
            }
          });
        }
      });
      const availableProfessions = Array.from(professionSet);

      // Map each beautician with real database calculations
      let enriched: any[] = beauticians.map((b: any, index: number) => {
        const completedBookings = completedCountMap.get(b.id) || 0;
        const isPro = Boolean(
          b.subscription &&
            isPaidSubscription(b.subscription.tier, b.subscription.status, b.subscription.currentPeriodEnd)
        );

        const businessTypes = Array.isArray(b.businessTypes) && b.businessTypes.length > 0
          ? (b.businessTypes as string[])
          : ['Beautician', 'Bridal Artist'];

        const isExactPincode = Boolean(searchPincode && b.pincode === searchPincode);

        // Resolve geographic coordinates (prefer studio's stored coordinates when present)
        let bLat: number;
        let bLng: number;
        if (
          typeof b.latitude === 'number' &&
          Number.isFinite(b.latitude) &&
          typeof b.longitude === 'number' &&
          Number.isFinite(b.longitude)
        ) {
          bLat = parseFloat(b.latitude.toFixed(6));
          bLng = parseFloat(b.longitude.toFixed(6));
        } else {
          const cKey = (b.city || 'coimbatore').toLowerCase().trim();
          const baseCoords = CITY_COORDS[cKey] || { lat: 11.0168, lng: 76.9558 };
          const latOffset = ((index % 5) - 2) * 0.012 + (index * 0.003);
          const lngOffset = (((index * 3) % 5) - 2) * 0.014 - (index * 0.002);
          bLat = parseFloat((baseCoords.lat + latOffset).toFixed(6));
          bLng = parseFloat((baseCoords.lng + lngOffset).toFixed(6));
        }

        // Real Haversine Distance in KM from customer
        const distanceKm = haversineDistanceKm(customerLat!, customerLng!, bLat, bLng);

        // Services & pricing
        const packages = Array.isArray(b.servicePackages) ? b.servicePackages : [];
        let startingPrice = 3000;
        if (packages.length > 0) {
          const prices = packages
            .map((p: any) => (p.pricePaise ? Number(p.pricePaise) / 100 : 0))
            .filter((p: number) => p > 0);
          if (prices.length > 0) {
            startingPrice = Math.min(...prices);
          }
        }

        const services = packages.length > 0
          ? packages.map((p: any) => p.name)
          : businessTypes;

        return {
          id: b.id,
          businessName: b.businessName,
          ownerName: b.ownerName,
          phone: b.phone,
          city: b.city || 'Coimbatore',
          address: b.address || `${b.businessName}, ${b.city || 'Coimbatore'} - ${b.pincode || ''}`,
          pincode: b.pincode || '',
          profilePhotoUrl: b.profilePhotoUrl || null,
          businessTypes,
          isPro,
          subscriptionTier: b.subscription?.tier || 'free',
          verified: true,
          completedBookingsCount: completedBookings,
          distanceKm,
          isExactPincode,
          startingPrice,
          services,
          latitude: bLat,
          longitude: bLng,
          experienceYears: typeof b.experienceYears === 'number' ? b.experienceYears : null,
          instagramHandle: b.instagramHandle || null,
          createdAt: b.createdAt,
        };
      });

      // 1. Text Search Filter (name, profession, location, pin)
      if (search) {
        enriched = enriched.filter((b) => {
          return (
            b.businessName.toLowerCase().includes(search) ||
            b.ownerName.toLowerCase().includes(search) ||
            b.city.toLowerCase().includes(search) ||
            b.address.toLowerCase().includes(search) ||
            b.pincode.includes(search) ||
            b.businessTypes.some((t: string) => t.toLowerCase().includes(search)) ||
            b.services.some((s: string) => s.toLowerCase().includes(search))
          );
        });
      }

      // 2. Profession / Category Filter
      const activeProf = profession || (category !== 'All' && category !== 'all' ? category : '');
      if (activeProf && activeProf.toLowerCase() !== 'all beauticians') {
        const pLower = activeProf.toLowerCase();
        enriched = enriched.filter((b) =>
          b.businessTypes.some((t: string) => t.toLowerCase().includes(pLower)) ||
          b.services.some((s: string) => s.toLowerCase().includes(pLower))
        );
      }

      // 3. Subscription Filter
      if (subscription === 'pro') {
        enriched = enriched.filter((b) => b.isPro);
      } else if (subscription === 'free') {
        enriched = enriched.filter((b) => !b.isPro);
      }

      // 4. Section & Radius Rules (Exact pincode matches are always preserved)
      if (searchPincode) {
        // If user searched a specific pincode, prioritize exact pincode matches
        const exactMatches = enriched.filter((b) => b.isExactPincode);
        let nonExact = enriched.filter((b) => !b.isExactPincode);
        if (radiusKm !== undefined && radiusKm > 0) {
          nonExact = nonExact.filter((b) => b.distanceKm <= radiusKm);
        }
        enriched = [...exactMatches, ...nonExact];
      } else if (section === 'nearby' && radiusKm !== undefined) {
        // Strictly only show beauticians within the selected radius (default 50 KM)
        enriched = enriched.filter((b) => b.distanceKm <= radiusKm!);
      } else if (radiusKm !== undefined && radiusKm > 0) {
        enriched = enriched.filter((b) => b.distanceKm <= radiusKm);
      }

      // 5. Ranking and Sorting Rules
      const userPrioritySort = (a: any, b: any) => {
        // 1. Exact pincode match comes first
        if (a.isExactPincode !== b.isExactPincode) {
          return a.isExactPincode ? -1 : 1;
        }
        // 2. Shilpi Subscriber (isPro) ranks #1
        if (a.isPro !== b.isPro) {
          return a.isPro ? -1 : 1;
        }
        // 3. Completed bookings count (more orders completed)
        if (b.completedBookingsCount !== a.completedBookingsCount) {
          return b.completedBookingsCount - a.completedBookingsCount;
        }
        // 4. Distance proximity
        return a.distanceKm - b.distanceKm;
      };

      if (searchPincode) {
        enriched.sort(userPrioritySort);
      } else if (section === 'top') {
        // Dedicated Top Beauticians Ranking
        if (rankingCriteria === 'bookings') {
          // Most bookings descending
          enriched.sort((a, b) => b.completedBookingsCount - a.completedBookingsCount || a.distanceKm - b.distanceKm);
        } else if (rankingCriteria === 'subscription') {
          // Subscription-based (Shilpi Pro priority)
          enriched.sort((a, b) => {
            if (a.isPro !== b.isPro) return a.isPro ? -1 : 1;
            return b.completedBookingsCount - a.completedBookingsCount;
          });
        } else {
          // Combined: Shilpi Pro priority, then bookings volume, then distance
          enriched.sort((a, b) => {
            if (a.isPro !== b.isPro) return a.isPro ? -1 : 1;
            if (b.completedBookingsCount !== a.completedBookingsCount) {
              return b.completedBookingsCount - a.completedBookingsCount;
            }
            return a.distanceKm - b.distanceKm;
          });
        }
      } else if (section === 'nearby') {
        // Nearby: sort strictly by distance proximity (closest first)
        enriched.sort((a, b) => {
          if (a.distanceKm !== b.distanceKm) return a.distanceKm - b.distanceKm;
          if (a.isPro !== b.isPro) return a.isPro ? -1 : 1;
          return b.completedBookingsCount - a.completedBookingsCount;
        });
      } else {
        // Section 'all' or explicit sortBy
        if (sortBy === 'distance') {
          enriched.sort((a, b) => a.distanceKm - b.distanceKm);
        } else if (sortBy === 'most_bookings') {
          enriched.sort((a, b) => b.completedBookingsCount - a.completedBookingsCount);
        } else if (sortBy === 'least_bookings') {
          enriched.sort((a, b) => a.completedBookingsCount - b.completedBookingsCount);
        } else if (sortBy === 'recently_registered' || sortBy === 'recent') {
          enriched.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
        } else {
          // Default: Pro first, then bookings, then distance
          enriched.sort((a, b) => {
            if (a.isPro !== b.isPro) return a.isPro ? -1 : 1;
            if (b.completedBookingsCount !== a.completedBookingsCount) {
              return b.completedBookingsCount - a.completedBookingsCount;
            }
            return a.distanceKm - b.distanceKm;
          });
        }
      }

      // 6. Dynamic Ranking Limit (Top 5, Top 10, Top 20, Top 50, Top 100, All)
      const totalBeforeLimit = enriched.length;
      if (rankingLimit && rankingLimit > 0) {
        enriched = enriched.slice(0, rankingLimit);
      }

      // 7. Pagination for large listings (Section 2 All Beauticians)
      const totalFiltered = enriched.length;
      const startIndex = (page - 1) * pageSize;
      const paginatedData = enriched.slice(startIndex, startIndex + pageSize);
      const totalPages = Math.ceil(totalFiltered / pageSize);

      const payload = {
        success: true,
        data: paginatedData,
        total: totalFiltered,
        totalUncapped: totalBeforeLimit,
        availableProfessions,
        pagination: {
          page,
          pageSize,
          totalPages,
          hasMore: startIndex + pageSize < totalFiltered,
        },
        meta: {
          section,
          radiusKm,
          rankingCriteria,
          rankingLimit: rankingLimit || 'all',
          subscription,
          category: activeProf || 'All Beauticians',
          customerCoords: { lat: customerLat, lng: customerLng },
        },
      };

      if (!hasAuth) {
        setBoundedDiscoveryCache(cacheKey, payload);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Cache-Control', 'public, max-age=30, stale-while-revalidate=60');
      }

      res.status(200).json(payload);
    } catch (error) {
      logger.error({ error }, 'Failed to fetch discovery beauticians');
      res.status(500).json({
        success: false,
        error: {
          code: 'DISCOVERY_ERROR',
          message: 'Could not fetch discovery beauticians.',
        },
      });
    }
  }
}

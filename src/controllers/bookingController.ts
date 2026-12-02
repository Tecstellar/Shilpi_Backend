import { Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { FinancialService } from '../services/financialService.js';
import { FREE_PLAN_LIMITS, SubscriptionService } from '../services/subscriptionService.js';
import { logger } from '../lib/logger.js';
import { isValidUuid, parsePositiveInt } from '../lib/httpUtils.js';

const CreateBookingSchema = z.object({
  clientId: z.string().uuid(),
  bookingDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be YYYY-MM-DD'),
  startTime: z.string().optional(),
  endTime: z.string().optional(),
  eventLocation: z.string().max(500).optional(),
  advancePaidPaise: z.number().int().nonnegative().default(0),
  notes: z.string().max(2000).optional(),
  items: z
    .array(
      z.object({
        servicePackageId: z.string().uuid().optional(),
        customTitle: z.string().trim().min(2).max(120),
        quantity: z.number().int().min(1).max(100).default(1),
        unitPricePaise: z.number().int().nonnegative(),
      })
    )
    .min(1, 'Booking must have at least one service item')
    .max(50),
});

const BookingStatusEnum = z.enum(['enquiry', 'confirmed', 'in_progress', 'completed', 'cancelled']);

const UpdateStatusSchema = z.object({
  status: BookingStatusEnum,
});

const RecordPaymentSchema = z.object({
  markFullyPaid: z.boolean().optional(),
  amountPaise: z.number().int().positive().optional(),
  paymentMode: z.enum(['cash', 'upi', 'bank_transfer', 'card']).default('upi'),
  notes: z.string().max(300).optional(),
});

class HttpDomainError extends Error {
  constructor(
    public statusCode: number,
    public code: string,
    message: string,
    public extra?: Record<string, any>
  ) {
    super(message);
  }
}

export class BookingController {
  // List bookings with tenant isolation and safe pagination
  static async list(req: Request, res: Response): Promise<void> {
    try {
      const beauticianId = req.beauticianId!;
      const { status, fromDate, toDate } = req.query;

      const take = parsePositiveInt(req.query.limit, 50, 1, 100);
      const page = parsePositiveInt(req.query.page, 1, 1, 10_000);
      const skip = (page - 1) * take;

      const where: any = { beauticianId };

      if (status) {
        const parsedStatus = BookingStatusEnum.safeParse(status);
        if (!parsedStatus.success) {
          res.status(400).json({ success: false, error: { message: 'Invalid booking status filter.' } });
          return;
        }
        where.status = parsedStatus.data;
      }

      if (fromDate || toDate) {
        where.bookingDate = {};
        if (fromDate) {
          const d = new Date(String(fromDate));
          if (Number.isNaN(d.getTime())) {
            res.status(400).json({ success: false, error: { message: 'Invalid fromDate filter.' } });
            return;
          }
          where.bookingDate.gte = d;
        }
        if (toDate) {
          const d = new Date(String(toDate));
          if (Number.isNaN(d.getTime())) {
            res.status(400).json({ success: false, error: { message: 'Invalid toDate filter.' } });
            return;
          }
          where.bookingDate.lte = d;
        }
      }

      const [total, bookings] = await Promise.all([
        prisma.booking.count({ where }),
        prisma.booking.findMany({
          where,
          take,
          skip,
          orderBy: { bookingDate: 'desc' },
          include: {
            client: { select: { id: true, name: true, phone: true } },
            items: true,
          },
        }),
      ]);

      const serialized = bookings.map((b) => ({
        ...b,
        totalAmountPaise: b.totalAmountPaise.toString(),
        advancePaidPaise: b.advancePaidPaise.toString(),
        balanceDuePaise: b.balanceDuePaise.toString(),
        totalAmountFormatted: FinancialService.formatRupees(b.totalAmountPaise),
        balanceDueFormatted: FinancialService.formatRupees(b.balanceDuePaise),
        items: b.items.map((i) => ({
          ...i,
          unitPricePaise: i.unitPricePaise.toString(),
          totalPricePaise: i.totalPricePaise.toString(),
        })),
      }));

      res.status(200).json({
        success: true,
        data: serialized,
        pagination: { total, page, limit: take },
      });
    } catch (error) {
      logger.error({ error }, 'List bookings failed');
      res.status(500).json({ success: false, error: { message: 'Internal server error' } });
    }
  }

  // Create booking atomically with tenant lock to enforce Free plan limit safely under concurrency
  static async create(req: Request, res: Response): Promise<void> {
    try {
      const beauticianId = req.beauticianId!;
      const parsed = CreateBookingSchema.safeParse(req.body);

      if (!parsed.success) {
        res.status(400).json({ success: false, error: parsed.error.format() });
        return;
      }

      const { clientId, bookingDate, startTime, endTime, eventLocation, advancePaidPaise, notes, items } =
        parsed.data;

      const parsedStartTime = startTime ? new Date(startTime) : null;
      const parsedEndTime = endTime ? new Date(endTime) : null;
      if ((parsedStartTime && Number.isNaN(parsedStartTime.getTime())) || (parsedEndTime && Number.isNaN(parsedEndTime.getTime()))) {
        res.status(400).json({ success: false, error: { message: 'Invalid start or end time format.' } });
        return;
      }

      const calcItems = items.map((i) => ({
        unitPricePaise: BigInt(i.unitPricePaise),
        quantity: i.quantity,
      }));
      const ledger = FinancialService.calculateBookingLedger(calcItems, BigInt(advancePaidPaise));

      const booking = await prisma.$transaction(
        async (tx) => {
          // Serialize per-studio order limit checks under concurrent requests
          await tx.$executeRaw`SELECT id FROM beauticians WHERE id = ${beauticianId}::uuid FOR UPDATE`;

          const client = await tx.client.findFirst({
            where: { id: clientId, beauticianId },
            select: { id: true },
          });

          if (!client) {
            throw new HttpDomainError(404, 'CLIENT_NOT_FOUND', 'Client not found in your directory');
          }

          const sub = await SubscriptionService.getStudioSummary(beauticianId, tx);
          if (!sub.isPremium && sub.usage.orders >= FREE_PLAN_LIMITS.orders) {
            throw new HttpDomainError(
              403,
              'FREE_PLAN_ORDER_LIMIT',
              `Free plan limit of ${FREE_PLAN_LIMITS.orders} orders reached. Please upgrade to Pro to create an order.`,
              { limit: FREE_PLAN_LIMITS.orders, used: sub.usage.orders }
            );
          }

          const createdBooking = await tx.booking.create({
            data: {
              beauticianId,
              clientId,
              bookingDate: new Date(`${bookingDate}T00:00:00.000Z`),
              startTime: parsedStartTime,
              endTime: parsedEndTime,
              eventLocation,
              totalAmountPaise: ledger.totalPaise,
              advancePaidPaise: ledger.advancePaidPaise,
              balanceDuePaise: ledger.balanceDuePaise,
              status: ledger.advancePaidPaise > 0n ? 'confirmed' : 'enquiry',
              notes,
              items: {
                create: items.map((item) => ({
                  servicePackageId: item.servicePackageId,
                  customTitle: item.customTitle,
                  quantity: item.quantity,
                  unitPricePaise: BigInt(item.unitPricePaise),
                  totalPricePaise: BigInt(item.unitPricePaise) * BigInt(item.quantity),
                })),
              },
            },
            include: {
              client: true,
              items: true,
            },
          });

          if (ledger.advancePaidPaise > 0n) {
            await tx.payment.create({
              data: {
                bookingId: createdBooking.id,
                amountPaise: ledger.advancePaidPaise,
                paymentMode: 'cash',
                status: 'successful',
                notes: 'Advance booking deposit',
              },
            });
          }

          return createdBooking;
        },
        { maxWait: 10000, timeout: 25000 }
      );

      res.status(201).json({
        success: true,
        data: {
          ...booking,
          totalAmountPaise: booking.totalAmountPaise.toString(),
          advancePaidPaise: booking.advancePaidPaise.toString(),
          balanceDuePaise: booking.balanceDuePaise.toString(),
          totalAmountFormatted: FinancialService.formatRupees(booking.totalAmountPaise),
          items: booking.items.map((item) => ({
            ...item,
            unitPricePaise: item.unitPricePaise.toString(),
            totalPricePaise: item.totalPricePaise.toString(),
          })),
        },
      });
    } catch (error: any) {
      if (error instanceof HttpDomainError) {
        res.status(error.statusCode).json({
          success: false,
          error: { code: error.code, message: error.message, ...(error.extra || {}) },
        });
        return;
      }
      logger.error({ error }, 'Create booking failed');
      res.status(500).json({ success: false, error: { message: 'Internal server error' } });
    }
  }

  static async updateStatus(req: Request, res: Response): Promise<void> {
    try {
      const beauticianId = req.beauticianId!;
      const id = String(req.params.id || '').trim();
      if (!isValidUuid(id)) {
        res.status(400).json({ success: false, error: { message: 'Invalid booking ID.' } });
        return;
      }

      const parsed = UpdateStatusSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ success: false, error: parsed.error.format() });
        return;
      }

      const result = await prisma.booking.updateMany({
        where: { id, beauticianId },
        data: { status: parsed.data.status },
      });

      if (result.count === 0) {
        res.status(404).json({ success: false, error: { message: 'Booking not found' } });
        return;
      }

      const updated = await prisma.booking.findUnique({ where: { id } });
      if (!updated) {
        res.status(404).json({ success: false, error: { message: 'Booking not found' } });
        return;
      }

      res.status(200).json({
        success: true,
        data: {
          ...updated,
          totalAmountPaise: updated.totalAmountPaise.toString(),
          advancePaidPaise: updated.advancePaidPaise.toString(),
          balanceDuePaise: updated.balanceDuePaise.toString(),
        },
      });
    } catch (error) {
      logger.error({ error }, 'Update booking status failed');
      res.status(500).json({ success: false, error: { message: 'Internal server error' } });
    }
  }

  // Record a full or partial payment with row-level FOR UPDATE lock to prevent double-payment races
  static async recordPayment(req: Request, res: Response): Promise<void> {
    try {
      const beauticianId = req.beauticianId!;
      const id = String(req.params.id || '').trim();
      if (!isValidUuid(id)) {
        res.status(400).json({ success: false, error: { message: 'Invalid booking ID.' } });
        return;
      }

      const parsed = RecordPaymentSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ success: false, error: parsed.error.format() });
        return;
      }

      const updated = await prisma.$transaction(
        async (tx) => {
          // Lock booking row before reading balance & appending payment
          const lockedRows = await tx.$queryRaw<Array<{ id: string }>>`
            SELECT id FROM bookings
            WHERE id = ${id}::uuid AND beautician_id = ${beauticianId}::uuid
            FOR UPDATE
          `;
          if (!lockedRows.length) {
            throw new HttpDomainError(404, 'BOOKING_NOT_FOUND', 'Booking not found');
          }

          const booking = await tx.booking.findUnique({ where: { id } });
          if (!booking) {
            throw new HttpDomainError(404, 'BOOKING_NOT_FOUND', 'Booking not found');
          }

          const remainingPaise =
            booking.totalAmountPaise > booking.advancePaidPaise
              ? booking.totalAmountPaise - booking.advancePaidPaise
              : 0n;

          const requestedPaise = parsed.data.markFullyPaid
            ? remainingPaise
            : parsed.data.amountPaise !== undefined
            ? BigInt(parsed.data.amountPaise)
            : remainingPaise;

          const payPaise = requestedPaise > remainingPaise ? remainingPaise : requestedPaise;

          if (payPaise > 0n) {
            await tx.payment.create({
              data: {
                bookingId: booking.id,
                amountPaise: payPaise,
                paymentMode: parsed.data.paymentMode,
                status: 'successful',
                notes:
                  parsed.data.notes ||
                  (payPaise === remainingPaise ? 'Full balance settled' : 'Balance payment recorded'),
              },
            });
          }

          const newAdvancePaise = booking.advancePaidPaise + payPaise;
          const newBalanceDuePaise =
            booking.totalAmountPaise > newAdvancePaise
              ? booking.totalAmountPaise - newAdvancePaise
              : 0n;

          return tx.booking.update({
            where: { id: booking.id },
            data: {
              advancePaidPaise: newAdvancePaise,
              balanceDuePaise: newBalanceDuePaise,
              status: booking.status === 'enquiry' && newAdvancePaise > 0n ? 'confirmed' : booking.status,
            },
          });
        },
        { maxWait: 10000, timeout: 25000 }
      );

      res.status(200).json({
        success: true,
        data: {
          ...updated,
          totalAmountPaise: updated.totalAmountPaise.toString(),
          advancePaidPaise: updated.advancePaidPaise.toString(),
          balanceDuePaise: updated.balanceDuePaise.toString(),
        },
      });
    } catch (error: any) {
      if (error instanceof HttpDomainError) {
        res.status(error.statusCode).json({
          success: false,
          error: { code: error.code, message: error.message },
        });
        return;
      }
      logger.error({ error }, 'Record booking payment failed');
      res.status(500).json({ success: false, error: { message: 'Internal server error' } });
    }
  }
}

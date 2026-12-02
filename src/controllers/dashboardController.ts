import { Request, Response } from 'express';
import { prisma } from '../lib/prisma.js';
import { FinancialService } from '../services/financialService.js';
import { logger } from '../lib/logger.js';

export class DashboardController {
  // Returns Studio Overview KPIs using SQL aggregates (zero full-table JS loops)
  static async getOverview(req: Request, res: Response): Promise<void> {
    try {
      const beauticianId = req.beauticianId!;
      const isDemo = beauticianId === '00000000-0000-0000-0000-000000000002';

      if (isDemo) {
        res.status(200).json({
          success: true,
          data: {
            metrics: {
              totalClients: 24,
              monthlyBookingsCount: 8,
              totalSalesPaise: '14600000',
              totalSalesFormatted: '₹1,46,000',
              totalExpensesPaise: '3250000',
              totalExpensesFormatted: '₹32,500',
              netProfitPaise: '11350000',
              netProfitFormatted: '₹1,13,500',
              profitMarginPercentage: 77.7,
            },
            upcomingAppointments: [
              {
                id: 'b1',
                clientName: 'Priya Raghavan',
                clientPhone: '+91 98842 10233',
                bookingDate: new Date(Date.now() + 86400000 * 2).toISOString(),
                startTime: new Date(Date.now() + 86400000 * 2).toISOString(),
                eventLocation: 'Le Meridien, Coimbatore',
                balanceDueFormatted: '₹8,000',
                status: 'confirmed',
              },
              {
                id: 'b2',
                clientName: 'Divya Krishnan',
                clientPhone: '+91 90031 55420',
                bookingDate: new Date(Date.now() + 86400000 * 5).toISOString(),
                startTime: new Date(Date.now() + 86400000 * 5).toISOString(),
                eventLocation: 'Radisson Blu, Peelamedu',
                balanceDueFormatted: '₹5,500',
                status: 'confirmed',
              },
              {
                id: 'b3',
                clientName: 'Anu Menon',
                clientPhone: '+91 94430 77812',
                bookingDate: new Date(Date.now() + 86400000 * 9).toISOString(),
                startTime: new Date(Date.now() + 86400000 * 9).toISOString(),
                eventLocation: 'Studio Booking',
                balanceDueFormatted: '₹12,000',
                status: 'enquiry',
              },
            ],
          },
        });
        return;
      }

      const now = new Date();
      const startOfTodayUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
      const startOfMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
      const endOfMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0, 23, 59, 59, 999));

      const [
        totalClients,
        monthlyBookings,
        confirmedUpcoming,
        paymentsAgg,
        expensesAgg,
      ] = await Promise.all([
        prisma.client.count({ where: { beauticianId } }),
        prisma.booking.count({
          where: {
            beauticianId,
            bookingDate: { gte: startOfMonth, lte: endOfMonth },
          },
        }),
        prisma.booking.findMany({
          where: {
            beauticianId,
            status: { in: ['confirmed', 'in_progress'] },
            bookingDate: { gte: startOfTodayUtc },
          },
          take: 5,
          orderBy: { bookingDate: 'asc' },
          include: {
            client: { select: { name: true, phone: true } },
          },
        }),
        prisma.payment.aggregate({
          where: {
            booking: { beauticianId },
            status: 'successful',
            receivedAt: { gte: startOfMonth, lte: endOfMonth },
          },
          _sum: { amountPaise: true },
        }),
        prisma.expense.aggregate({
          where: {
            beauticianId,
            expenseDate: { gte: startOfMonth, lte: endOfMonth },
          },
          _sum: { amountPaise: true },
        }),
      ]);

      const totalSalesPaise = paymentsAgg._sum.amountPaise ?? 0n;
      const totalExpensesPaise = expensesAgg._sum.amountPaise ?? 0n;
      const profitLedger = FinancialService.calculateNetProfit(totalSalesPaise, totalExpensesPaise);

      res.status(200).json({
        success: true,
        data: {
          metrics: {
            totalClients,
            monthlyBookingsCount: monthlyBookings,
            totalSalesPaise: totalSalesPaise.toString(),
            totalSalesFormatted: FinancialService.formatRupees(totalSalesPaise),
            totalExpensesPaise: totalExpensesPaise.toString(),
            totalExpensesFormatted: FinancialService.formatRupees(totalExpensesPaise),
            netProfitPaise: profitLedger.netProfitPaise.toString(),
            netProfitFormatted: FinancialService.formatRupees(profitLedger.netProfitPaise),
            profitMarginPercentage: profitLedger.marginPercentage,
          },
          upcomingAppointments: confirmedUpcoming.map((b) => ({
            id: b.id,
            clientName: b.client.name,
            clientPhone: b.client.phone,
            bookingDate: b.bookingDate,
            startTime: b.startTime,
            eventLocation: b.eventLocation,
            balanceDueFormatted: FinancialService.formatRupees(b.balanceDuePaise),
            status: b.status,
          })),
        },
      });
    } catch (error) {
      logger.error({ error }, 'Get dashboard overview failed');
      res.status(500).json({ success: false, error: { message: 'Internal server error' } });
    }
  }
}

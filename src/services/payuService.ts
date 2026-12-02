import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { config } from '../config/index.js';
import { prisma } from '../lib/prisma.js';
import { logger } from '../lib/logger.js';
import { FREE_PLAN_LIMITS, isPaidSubscription } from './subscriptionService.js';
import { clearAdminCache } from '../controllers/adminController.js';

export const SUBSCRIPTION_PLAN_CATALOG: Record<
  number,
  {
    months: number;
    perMonthInr: number;
    totalInr: number;
    tier: 'pro_monthly' | 'pro_annual';
    label: string;
  }
> = {
  3: {
    months: 3,
    perMonthInr: 499,
    totalInr: 1497,
    tier: 'pro_monthly',
    label: 'Shilpi Pro · 3 Months',
  },
  6: {
    months: 6,
    perMonthInr: 449,
    totalInr: 2694,
    tier: 'pro_monthly',
    label: 'Shilpi Pro · 6 Months',
  },
  12: {
    months: 12,
    perMonthInr: 399,
    totalInr: 4788,
    tier: 'pro_annual',
    label: 'Shilpi Pro · 12 Months',
  },
};

let tableInitPromise: Promise<void> | null = null;

export function ensurePayuTransactionTable(): Promise<void> {
  if (!tableInitPromise) {
    tableInitPromise = (async () => {
      try {
        await prisma.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "subscription_transactions" (
            "id" UUID NOT NULL DEFAULT gen_random_uuid(),
            "beautician_id" UUID NOT NULL,
            "txnid" VARCHAR(64) NOT NULL,
            "mihpayid" VARCHAR(80),
            "plan_months" INTEGER NOT NULL,
            "tier" "SubscriptionTier" NOT NULL,
            "amount_paise" BIGINT NOT NULL,
            "amount_inr" VARCHAR(20) NOT NULL,
            "gst_paise" BIGINT NOT NULL DEFAULT 0,
            "status" VARCHAR(24) NOT NULL DEFAULT 'pending',
            "payment_mode" VARCHAR(30),
            "bank_ref_num" VARCHAR(100),
            "error_message" TEXT,
            "period_start" TIMESTAMP(3),
            "period_end" TIMESTAMP(3),
            "paid_at" TIMESTAMP(3),
            "raw_response" JSONB,
            "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "subscription_transactions_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "subscription_transactions_beautician_id_fkey"
              FOREIGN KEY ("beautician_id") REFERENCES "beauticians"("id")
              ON DELETE CASCADE ON UPDATE CASCADE
          )
        `);
        await prisma.$executeRawUnsafe(`
          CREATE UNIQUE INDEX IF NOT EXISTS "subscription_transactions_txnid_key"
            ON "subscription_transactions"("txnid")
        `);
        await prisma.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "subscription_transactions_beautician_id_created_at_idx"
            ON "subscription_transactions"("beautician_id", "created_at")
        `);
        await prisma.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "subscription_transactions_status_created_at_idx"
            ON "subscription_transactions"("status", "created_at")
        `);
      } catch (err) {
        tableInitPromise = null;
        logger.warn({ err }, 'Could not ensure subscription_transactions table');
      }
    })();
  }
  return tableInitPromise;
}

export function addCalendarMonths(base: Date, months: number): Date {
  const result = new Date(base.getTime());
  const originalDay = result.getDate();
  result.setMonth(result.getMonth() + months);
  if (result.getDate() !== originalDay) {
    result.setDate(0);
  }
  return result;
}

export function getPayuActionUrl(): string {
  return config.payu.env === 'test'
    ? 'https://test.payu.in/_payment'
    : 'https://secure.payu.in/_payment';
}

export function getPayuVerifyApiUrl(): string {
  return config.payu.env === 'test'
    ? 'https://test.payu.in/merchant/postservice?form=2'
    : 'https://info.payu.in/merchant/postservice?form=2';
}

export function sanitizePayuField(value: string | null | undefined, fallback = ''): string {
  const cleaned = String(value || '')
    .replace(/[\r\n|<>]/g, ' ')
    .trim();
  return cleaned || fallback;
}

export function extractTenDigitPhone(raw: string | null | undefined): string {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length >= 10) return digits.slice(-10);
  return '9999999999';
}

export function generatePayuForwardHash(params: {
  key: string;
  txnid: string;
  amount: string;
  productinfo: string;
  firstname: string;
  email: string;
  udf1?: string;
  udf2?: string;
  udf3?: string;
  udf4?: string;
  udf5?: string;
  salt: string;
}): string {
  const hashString = [
    params.key,
    params.txnid,
    params.amount,
    params.productinfo,
    params.firstname,
    params.email,
    params.udf1 || '',
    params.udf2 || '',
    params.udf3 || '',
    params.udf4 || '',
    params.udf5 || '',
    '',
    '',
    '',
    '',
    '',
    params.salt,
  ].join('|');

  return crypto.createHash('sha512').update(hashString).digest('hex').toLowerCase();
}

export function verifyPayuResponseHash(params: {
  salt: string;
  key: string;
  txnid: string;
  amount: string;
  productinfo: string;
  firstname: string;
  email: string;
  status: string;
  udf1?: string;
  udf2?: string;
  udf3?: string;
  udf4?: string;
  udf5?: string;
  additionalCharges?: string;
  postedHash: string;
}): boolean {
  const parts = [
    params.salt,
    params.status,
    '',
    '',
    '',
    '',
    '',
    params.udf5 || '',
    params.udf4 || '',
    params.udf3 || '',
    params.udf2 || '',
    params.udf1 || '',
    params.email,
    params.firstname,
    params.productinfo,
    params.amount,
    params.txnid,
    params.key,
  ];
  if (params.additionalCharges && String(params.additionalCharges).trim()) {
    parts.unshift(String(params.additionalCharges).trim());
  }

  const expected = crypto.createHash('sha512').update(parts.join('|')).digest('hex').toLowerCase();
  const actual = String(params.postedHash || '').trim().toLowerCase();
  if (!actual || expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(actual));
}

function getCheckoutTokenSecret(): string {
  return crypto
    .createHash('sha256')
    .update(`${config.jwt.secret}:payu_checkout_v1`)
    .digest('hex');
}

export function safeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function signPayuCheckoutToken(txnid: string, beauticianId: string): string {
  return jwt.sign(
    { txnid, beauticianId, purpose: 'payu_checkout' },
    getCheckoutTokenSecret(),
    { expiresIn: '30m' }
  );
}

export function verifyPayuCheckoutToken(
  token: string
): { txnid: string; beauticianId: string } | null {
  try {
    const decoded = jwt.verify(token, getCheckoutTokenSecret()) as any;
    if (decoded?.purpose !== 'payu_checkout' || !decoded?.txnid || !decoded?.beauticianId) {
      return null;
    }
    return { txnid: String(decoded.txnid), beauticianId: String(decoded.beauticianId) };
  } catch {
    return null;
  }
}

export async function finalizePayuTransaction(params: {
  txnid: string;
  payuStatus: string;
  mihpayid?: string;
  paymentMode?: string;
  bankRefNum?: string;
  errorMessage?: string;
  rawResponse?: any;
  ipAddress?: string;
}) {
  await ensurePayuTransactionTable();

  const normalizedPayuStatus = String(params.payuStatus || '').trim().toLowerCase();
  const mappedStatus =
    normalizedPayuStatus === 'success'
      ? 'success'
      : normalizedPayuStatus === 'usercancelled' || normalizedPayuStatus === 'cancelled'
      ? 'cancelled'
      : 'failed';

  const result = await prisma.$transaction(async (tx) => {
    // Atomic conditional claim prevents concurrent callback/webhook/poll double-activation.
    // If PayU confirms a valid success (after hash + S2S + mihpayid replay checks),
    // allow reclaiming locally expired/failed/cancelled pending attempts so delayed UPI
    // approvals still credit Pro, while never overwriting success/processing/refunded/chargeback.
    const claimableStatuses =
      mappedStatus === 'success'
        ? ['pending', 'expired', 'failed', 'cancelled']
        : ['pending'];
    const claimed = await tx.subscriptionTransaction.updateMany({
      where: { txnid: params.txnid, status: { in: claimableStatuses } },
      data: { status: 'processing' },
    });

    const record = await tx.subscriptionTransaction.findUnique({
      where: { txnid: params.txnid },
    });

    if (!record) {
      return null;
    }

    if (claimed.count === 0) {
      const existingSub = await tx.subscription.findUnique({
        where: { beauticianId: record.beauticianId },
      });
      return { record, subscription: existingSub, alreadyFinalized: true };
    }

    const now = new Date();

    if (mappedStatus !== 'success') {
      const failedRecord = await tx.subscriptionTransaction.update({
        where: { id: record.id },
        data: {
          status: mappedStatus,
          mihpayid: params.mihpayid || record.mihpayid,
          paymentMode: params.paymentMode || record.paymentMode,
          bankRefNum: params.bankRefNum || record.bankRefNum,
          errorMessage: params.errorMessage || 'Payment was not completed.',
          rawResponse: params.rawResponse ?? record.rawResponse,
        },
      });
      const existingSub = await tx.subscription.findUnique({
        where: { beauticianId: record.beauticianId },
      });
      return { record: failedRecord, subscription: existingSub, alreadyFinalized: false };
    }

    // Prevent replay of a PayU mihpayid across multiple txnid orders
    if (params.mihpayid) {
      const duplicateMihpay = await tx.subscriptionTransaction.findFirst({
        where: {
          mihpayid: params.mihpayid,
          txnid: { not: record.txnid },
          status: 'success',
        },
        select: { id: true, txnid: true },
      });
      if (duplicateMihpay) {
        logger.error(
          { txnid: record.txnid, mihpayid: params.mihpayid, existingTxnid: duplicateMihpay.txnid },
          'SECURITY ALERT: Duplicate PayU mihpayid replay attempt blocked'
        );
        const rejectedRecord = await tx.subscriptionTransaction.update({
          where: { id: record.id },
          data: {
            status: 'failed',
            errorMessage: 'Duplicate PayU payment reference rejected.',
            rawResponse: params.rawResponse ?? record.rawResponse,
          },
        });
        const existingSub = await tx.subscription.findUnique({
          where: { beauticianId: record.beauticianId },
        });
        return { record: rejectedRecord, subscription: existingSub, alreadyFinalized: false };
      }
    }

    const existingSub = await tx.subscription.findUnique({
      where: { beauticianId: record.beauticianId },
    });

    const currentlyActivePaid =
      existingSub &&
      isPaidSubscription(existingSub.tier, existingSub.status, existingSub.currentPeriodEnd) &&
      existingSub.currentPeriodEnd > now;

    const periodStart = currentlyActivePaid ? existingSub.currentPeriodStart : now;
    const periodEnd = addCalendarMonths(
      currentlyActivePaid ? existingSub.currentPeriodEnd : now,
      record.planMonths
    );

    const payuRef = params.mihpayid || record.txnid;

    const updatedSub = await tx.subscription.upsert({
      where: { beauticianId: record.beauticianId },
      update: {
        tier: record.tier,
        status: 'active',
        currentPeriodStart: periodStart,
        currentPeriodEnd: periodEnd,
        razorpaySubscriptionId: payuRef.slice(0, 100),
        clientLimit: 5000,
        galleryLimit: 2000,
      },
      create: {
        beauticianId: record.beauticianId,
        tier: record.tier,
        status: 'active',
        currentPeriodStart: periodStart,
        currentPeriodEnd: periodEnd,
        razorpaySubscriptionId: payuRef.slice(0, 100),
        clientLimit: 5000,
        galleryLimit: 2000,
      },
    });

    const updatedRecord = await tx.subscriptionTransaction.update({
      where: { id: record.id },
      data: {
        status: 'success',
        mihpayid: params.mihpayid || record.mihpayid,
        paymentMode: params.paymentMode || record.paymentMode,
        bankRefNum: params.bankRefNum || record.bankRefNum,
        errorMessage: null,
        periodStart,
        periodEnd,
        paidAt: now,
        rawResponse: params.rawResponse ?? record.rawResponse,
      },
    });

    const endLabel = periodEnd.toLocaleDateString('en-GB', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    });

    await tx.notification.create({
      data: {
        beauticianId: record.beauticianId,
        type: 'subscription_alert',
        title: 'Shilpi Pro Activated',
        message: `${record.planMonths}-month Shilpi Pro plan activated (₹${record.amountInr}). Valid until ${endLabel}.`,
        actionUrl: 'subscription',
      },
    });

    await tx.auditLog.create({
      data: {
        beauticianId: record.beauticianId,
        action: 'SUBSCRIPTION_PAYU_ACTIVATED',
        targetTable: 'subscriptions',
        targetId: updatedSub.id,
        ipAddress: params.ipAddress ? params.ipAddress.slice(0, 45) : null,
      },
    });

    return { record: updatedRecord, subscription: updatedSub, alreadyFinalized: false };
  });

  if (result) {
    clearAdminCache();
  }

  return result;
}

export interface PayuS2SResult {
  reachable: boolean;
  status?: string;
  mihpayid?: string;
  paymentMode?: string;
  bankRefNum?: string;
  amount?: number;
  errorMessage?: string;
  raw?: any;
}

export async function queryPayuTransactionS2S(txnid: string): Promise<PayuS2SResult> {
  if (!config.payu.merchantKey || !config.payu.merchantSalt) {
    return { reachable: false };
  }

  const hashInput = `${config.payu.merchantKey}|verify_payment|${txnid}|${config.payu.merchantSalt}`;
  const hash = crypto.createHash('sha512').update(hashInput).digest('hex').toLowerCase();

  const body = new URLSearchParams({
    key: config.payu.merchantKey,
    command: 'verify_payment',
    var1: txnid,
    hash,
  });

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);

  try {
    const res = await fetch(getPayuVerifyApiUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: controller.signal,
    });
    if (!res.ok) return { reachable: false };
    const json: any = await res.json();
    const details = json?.transaction_details?.[txnid];
    if (!details) return { reachable: false };

    return {
      reachable: true,
      status: String(details.status || '').toLowerCase(),
      mihpayid: details.mihpayid ? String(details.mihpayid) : undefined,
      paymentMode: details.mode ? String(details.mode) : undefined,
      bankRefNum: details.bank_ref_num ? String(details.bank_ref_num) : undefined,
      amount: Number(details.amt ?? details.amount ?? 0),
      errorMessage: details.error_Message || details.field9 || undefined,
      raw: details,
    };
  } catch (err) {
    logger.warn({ err, txnid }, 'PayU S2S verify_payment request failed');
    return { reachable: false };
  } finally {
    clearTimeout(timeout);
  }
}

export async function verifyPendingTransactionWithPayu(txnid: string): Promise<void> {
  const existing = await prisma.subscriptionTransaction.findUnique({
    where: { txnid },
  });
  if (!existing || existing.status !== 'pending') return;

  const s2s = await queryPayuTransactionS2S(txnid);
  if (!s2s.reachable || !s2s.status) return;

  const expectedAmount = Number(existing.amountInr);

  if (s2s.status === 'success') {
    if (s2s.amount === undefined || Math.abs(s2s.amount - expectedAmount) > 0.01) {
      logger.error(
        { txnid, remoteAmount: s2s.amount, expectedAmount },
        'PayU verify_payment amount mismatch'
      );
      return;
    }
    await finalizePayuTransaction({
      txnid,
      payuStatus: 'success',
      mihpayid: s2s.mihpayid,
      paymentMode: s2s.paymentMode,
      bankRefNum: s2s.bankRefNum,
      rawResponse: s2s.raw,
    });
  } else if (s2s.status === 'failure' || s2s.status === 'failed') {
    await finalizePayuTransaction({
      txnid,
      payuStatus: 'failure',
      mihpayid: s2s.mihpayid,
      errorMessage: s2s.errorMessage || 'Payment failed at PayU.',
      rawResponse: s2s.raw,
    });
  }
}

export async function handlePayuRefundOrChargeback(params: {
  txnid: string;
  mihpayid?: string;
  eventKind: 'refunded' | 'chargeback';
  reason?: string;
  rawResponse?: any;
  ipAddress?: string;
}) {
  await ensurePayuTransactionTable();
  const now = new Date();

  const result = await prisma.$transaction(async (tx) => {
    const record = await tx.subscriptionTransaction.findFirst({
      where: params.txnid
        ? { txnid: params.txnid }
        : params.mihpayid
        ? { mihpayid: params.mihpayid }
        : { id: '00000000-0000-0000-0000-000000000000' },
    });

    if (!record) return null;
    if (record.status === 'refunded' || record.status === 'chargeback') {
      return { record, alreadyHandled: true };
    }

    const updatedRecord = await tx.subscriptionTransaction.update({
      where: { id: record.id },
      data: {
        status: params.eventKind,
        mihpayid: params.mihpayid || record.mihpayid,
        errorMessage:
          params.reason ||
          (params.eventKind === 'chargeback'
            ? 'Payment reversed due to chargeback.'
            : 'Payment refunded via PayU.'),
        rawResponse: params.rawResponse ?? record.rawResponse,
      },
    });

    const sub = await tx.subscription.findUnique({
      where: { beauticianId: record.beauticianId },
    });

    if (sub) {
      await tx.subscription.update({
        where: { beauticianId: record.beauticianId },
        data: {
          tier: 'free',
          status: 'cancelled',
          currentPeriodEnd: now,
          clientLimit: FREE_PLAN_LIMITS.clients,
          galleryLimit: FREE_PLAN_LIMITS.gallery,
        },
      });
    }

    await tx.notification.create({
      data: {
        beauticianId: record.beauticianId,
        type: 'subscription_alert',
        title:
          params.eventKind === 'chargeback'
            ? 'Subscription Reversed (Chargeback)'
            : 'Subscription Refunded',
        message: `Transaction ${record.txnid} was marked ${params.eventKind}. Your studio plan has been reverted to Free Tier.`,
        actionUrl: 'subscription',
      },
    });

    await tx.auditLog.create({
      data: {
        beauticianId: record.beauticianId,
        action:
          params.eventKind === 'chargeback'
            ? 'SUBSCRIPTION_PAYU_CHARGEBACK'
            : 'SUBSCRIPTION_PAYU_REFUNDED',
        targetTable: 'subscriptions',
        targetId: sub?.id || null,
        ipAddress: params.ipAddress ? params.ipAddress.slice(0, 45) : null,
      },
    });

    return { record: updatedRecord, alreadyHandled: false };
  });

  if (result) {
    clearAdminCache();
  }
  return result;
}

let reconciliationTimerStarted = false;

export function startPayuReconciliationJob(): void {
  if (reconciliationTimerStarted) return;
  reconciliationTimerStarted = true;

  const runReconcile = async () => {
    try {
      await ensurePayuTransactionTable();
      const now = Date.now();
      const twentyFourHoursAgo = new Date(now - 24 * 60 * 60 * 1000);
      const tenSecondsAgo = new Date(now - 10 * 1000);

      // 1. Expire stale pending transactions older than 24h
      await prisma.subscriptionTransaction.updateMany({
        where: {
          status: 'pending',
          createdAt: { lt: twentyFourHoursAgo },
        },
        data: {
          status: 'expired',
          errorMessage: 'Checkout session expired without completed payment.',
        },
      });

      // 2. Reconcile recent pending transactions with PayU S2S verify_payment
      if (!config.payu.merchantKey || !config.payu.merchantSalt) return;
      const pendingRows = await prisma.subscriptionTransaction.findMany({
        where: {
          status: 'pending',
          createdAt: { gte: twentyFourHoursAgo, lte: tenSecondsAgo },
        },
        orderBy: { createdAt: 'desc' },
        take: 25,
        select: { txnid: true },
      });

      for (const row of pendingRows) {
        await verifyPendingTransactionWithPayu(row.txnid);
      }
    } catch (err) {
      logger.warn({ err }, 'PayU reconciliation sweep skipped');
    }
  };

  const timer = setInterval(() => {
    void runReconcile();
  }, 5 * 60 * 1000);
  timer.unref();
}

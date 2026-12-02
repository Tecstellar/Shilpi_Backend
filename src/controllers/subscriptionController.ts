import crypto from 'crypto';
import { Request, Response } from 'express';
import { z } from 'zod';
import { config } from '../config/index.js';
import { prisma } from '../lib/prisma.js';
import { logger } from '../lib/logger.js';
import { SubscriptionService } from '../services/subscriptionService.js';
import { getClientIp } from '../lib/httpUtils.js';
import {
  SUBSCRIPTION_PLAN_CATALOG,
  ensurePayuTransactionTable,
  extractTenDigitPhone,
  finalizePayuTransaction,
  generatePayuForwardHash,
  getPayuActionUrl,
  handlePayuRefundOrChargeback,
  queryPayuTransactionS2S,
  safeEqualStrings,
  sanitizePayuField,
  signPayuCheckoutToken,
  verifyPayuCheckoutToken,
  verifyPayuResponseHash,
  verifyPendingTransactionWithPayu,
} from '../services/payuService.js';

const InitiatePayuSchema = z.object({
  planMonths: z.union([z.literal(3), z.literal(6), z.literal(12)]),
  returnUrl: z.string().trim().max(256).optional(),
});

// Allow HTTPS form actions/redirects because PayU (_payment -> api.payu.in -> bank/UPI pages)
// performs 302 redirects across PayU domains, which Chromium validates against form-action CSP.
const PAYU_HTML_CSP =
  "default-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; form-action 'self' https:;";

function sendPayuHtml(res: Response, statusCode: number, html: string): void {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', PAYU_HTML_CSP);
  res.status(statusCode).type('html').send(html);
}

function sanitizeAppReturnUrl(raw?: unknown): string {
  const candidate = String(raw || '').trim();
  if (
    candidate &&
    candidate.length <= 256 &&
    /^(shilpi|exp|exps):\/\/[^\s"'<>]+$/i.test(candidate)
  ) {
    return candidate;
  }
  return 'shilpi://subscription/result';
}

function buildPayuResultDeepLink(baseReturnUrl: string, txnid?: string, success?: boolean): string {
  const base = sanitizeAppReturnUrl(baseReturnUrl);
  if (!txnid) return base;
  const sep = base.includes('?') ? '&' : '?';
  return `${base}${sep}txnid=${encodeURIComponent(txnid)}&status=${success ? 'success' : 'failed'}`;
}

function escapeHtml(raw: string): string {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function resolvePublicBaseUrl(req: Request): string {
  if (config.payu.callbackBaseUrl) {
    return config.payu.callbackBaseUrl;
  }
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0]?.trim();
  const proto = forwardedProto || req.protocol || 'http';
  const host = req.get('host') || `localhost:${config.port}`;
  return `${proto}://${host}`;
}

function renderAutoSubmitCheckoutHtml(params: {
  actionUrl: string;
  fields: Record<string, string>;
  planLabel: string;
  amountInr: string;
}): string {
  const inputs = Object.entries(params.fields)
    .map(
      ([k, v]) =>
        `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}" />`
    )
    .join('\n');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Redirecting to PayU — Shilpi Pro</title>
  <style>
    body { margin:0; font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif; background:#121216; color:#fff; display:flex; align-items:center; justify-content:center; min-height:100vh; padding:20px; }
    .card { width:100%; max-width:380px; background:#1b1b22; border:1px solid rgba(255,255,255,0.1); border-radius:20px; padding:28px 22px; text-align:center; }
    .kicker { font-size:11px; letter-spacing:1.4px; color:#ff4d8d; font-weight:700; text-transform:uppercase; }
    h1 { font-size:20px; margin:10px 0 6px; }
    p { font-size:13px; color:rgba(255,255,255,0.7); line-height:1.5; margin:0 0 18px; }
    .amt { font-size:28px; font-weight:800; color:#fff; margin:8px 0 18px; }
    .btn { background:#e8276b; color:#fff; border:none; border-radius:12px; padding:13px 20px; font-size:14px; font-weight:700; width:100%; cursor:pointer; }
  </style>
</head>
<body>
  <div class="card">
    <div class="kicker">SHILPI PRO CHECKOUT</div>
    <h1>${escapeHtml(params.planLabel)}</h1>
    <div class="amt">₹${escapeHtml(params.amountInr)}</div>
    <p>Connecting securely to PayU Payment Gateway (UPI, Cards &amp; NetBanking)...</p>
    <form id="payuCheckoutForm" method="POST" action="${escapeHtml(params.actionUrl)}">
      ${inputs}
      <button type="submit" class="btn">Proceed to PayU</button>
    </form>
  </div>
  <script>
    setTimeout(function () {
      var form = document.getElementById('payuCheckoutForm');
      if (form) form.submit();
    }, 350);
  </script>
</body>
</html>`;
}

function renderCallbackResultHtml(params: {
  success: boolean;
  title: string;
  subtitle: string;
  txnid?: string;
  mihpayid?: string;
  amountInr?: string;
  validUntil?: string;
  returnUrl?: string;
}): string {
  const accent = params.success ? '#16a34a' : '#dc2626';
  const badge = params.success ? 'PAYMENT VERIFIED' : 'PAYMENT NOT COMPLETED';
  const deepLinkUrl = buildPayuResultDeepLink(
    params.returnUrl || 'shilpi://subscription/result',
    params.txnid,
    params.success
  );
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(params.title)} — Shilpi</title>
  <style>
    body { margin:0; font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif; background:#121216; color:#fff; display:flex; align-items:center; justify-content:center; min-height:100vh; padding:20px; }
    .card { width:100%; max-width:400px; background:#ffffff; color:#121212; border-radius:24px; padding:28px 22px; text-align:center; box-shadow:0 16px 40px rgba(0,0,0,0.35); }
    .pill { display:inline-block; padding:5px 12px; border-radius:999px; font-size:10px; font-weight:800; letter-spacing:1px; color:#fff; background:${accent}; }
    h1 { font-size:22px; margin:14px 0 8px; }
    p { font-size:13.5px; color:rgba(18,18,18,0.7); line-height:1.5; margin:0 0 18px; }
    .meta { background:#f4f4f6; border-radius:14px; padding:14px; text-align:left; font-size:12.5px; margin-bottom:18px; }
    .row { display:flex; justify-content:space-between; margin:5px 0; gap:10px; }
    .lbl { color:rgba(18,18,18,0.55); font-weight:600; }
    .val { font-weight:700; color:#121212; text-align:right; word-break:break-all; }
    .openBtn { display:block; background:#e8276b; color:#ffffff; text-decoration:none; font-weight:800; font-size:13px; letter-spacing:0.7px; padding:13px 18px; border-radius:12px; margin-bottom:12px; }
    .note { font-size:12px; font-weight:600; color:rgba(18,18,18,0.6); }
  </style>
</head>
<body>
  <div class="card">
    <span class="pill">${escapeHtml(badge)}</span>
    <h1>${escapeHtml(params.title)}</h1>
    <p>${escapeHtml(params.subtitle)}</p>
    <div class="meta">
      ${params.amountInr ? `<div class="row"><span class="lbl">Amount</span><span class="val">₹${escapeHtml(params.amountInr)}</span></div>` : ''}
      ${params.validUntil ? `<div class="row"><span class="lbl">Pro Valid Until</span><span class="val">${escapeHtml(params.validUntil)}</span></div>` : ''}
      ${params.txnid ? `<div class="row"><span class="lbl">Transaction ID</span><span class="val">${escapeHtml(params.txnid)}</span></div>` : ''}
      ${params.mihpayid ? `<div class="row"><span class="lbl">PayU Ref</span><span class="val">${escapeHtml(params.mihpayid)}</span></div>` : ''}
    </div>
    <a class="openBtn" href="${escapeHtml(deepLinkUrl)}">OPEN SHILPI APP</a>
    <div class="note">Returning you to Shilpi automatically...</div>
  </div>
  <script>
    setTimeout(function () {
      window.location.href = ${JSON.stringify(deepLinkUrl)};
    }, 900);
  </script>
</body>
</html>`;
}

export class SubscriptionController {
  static async getLimits(req: Request, res: Response): Promise<void> {
    try {
      const beauticianId = req.beauticianId!;
      const summary = await SubscriptionService.getStudioSummary(beauticianId);

      res.status(200).json({
        success: true,
        data: {
          tier: summary.tier,
          status: summary.status,
          isPremium: summary.isPremium,
          is_premium: summary.isPremium,
          currentPeriodStart: summary.currentPeriodStart,
          currentPeriodEnd: summary.currentPeriodEnd,
          limits: summary.limits,
          usage: {
            orders: { used: summary.usage.orders, max: summary.limits.orders },
            clients: { used: summary.usage.clients, max: summary.limits.clients },
            gallery: { used: summary.usage.gallery, max: summary.limits.gallery },
            closes: { used: summary.usage.gallery, max: summary.limits.gallery },
            packages: { used: summary.usage.packages, max: null },
            reminders: { used: summary.usage.reminders, max: null },
          },
          counts: summary.usage,
          remaining: summary.remaining,
        },
      });
    } catch (error) {
      logger.error({ error }, 'Fetch subscription limits failed');
      res.status(500).json({ success: false, error: { message: 'Internal server error' } });
    }
  }

  static async initiatePayuCheckout(req: Request, res: Response): Promise<void> {
    try {
      const beauticianId = req.beauticianId!;
      if (!config.payu.merchantKey || !config.payu.merchantSalt) {
        res.status(503).json({
          success: false,
          error: {
            code: 'PAYU_NOT_CONFIGURED',
            message:
              'PayU Merchant Key and Salt are not configured on the backend yet.',
          },
        });
        return;
      }

      const parsed = InitiatePayuSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          error: { message: 'Please choose a valid 3, 6, or 12 month plan.' },
        });
        return;
      }

      const plan = SUBSCRIPTION_PLAN_CATALOG[parsed.data.planMonths];
      if (!plan) {
        res.status(400).json({
          success: false,
          error: { message: 'Unsupported subscription plan.' },
        });
        return;
      }

      await ensurePayuTransactionTable();

      const beautician = await prisma.beautician.findUnique({
        where: { id: beauticianId },
        select: { id: true, ownerName: true, businessName: true, phone: true },
      });

      if (!beautician) {
        res.status(404).json({ success: false, error: { message: 'Studio account not found.' } });
        return;
      }

      const fifteenMinsAgo = new Date(Date.now() - 15 * 60 * 1000);
      const threeMinsAgo = new Date(Date.now() - 3 * 60 * 1000);

      await prisma.subscriptionTransaction.updateMany({
        where: {
          beauticianId,
          status: 'pending',
          createdAt: { lt: fifteenMinsAgo },
        },
        data: {
          status: 'expired',
          errorMessage: 'Superseded or expired checkout session.',
        },
      });

      const recentPending = await prisma.subscriptionTransaction.findFirst({
        where: {
          beauticianId,
          planMonths: plan.months,
          status: 'pending',
          createdAt: { gte: threeMinsAgo },
        },
        orderBy: { createdAt: 'desc' },
      });

      const txnid =
        recentPending?.txnid ||
        `SHILPI${Date.now()}${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
      const amountPaise = BigInt(plan.totalInr * 100);
      const amountInr = plan.totalInr.toFixed(2);
      const gstInr = Math.round(plan.totalInr - plan.totalInr / 1.18);
      const gstPaise = BigInt(gstInr * 100);

      const safeReturnUrl = sanitizeAppReturnUrl(parsed.data.returnUrl);

      if (!recentPending) {
        await prisma.subscriptionTransaction.create({
          data: {
            beauticianId,
            txnid,
            planMonths: plan.months,
            tier: plan.tier,
            amountPaise,
            amountInr,
            gstPaise,
            status: 'pending',
            rawResponse: { returnUrl: safeReturnUrl },
          },
        });
      } else if (safeReturnUrl !== 'shilpi://subscription/result') {
        await prisma.subscriptionTransaction.update({
          where: { id: recentPending.id },
          data: { rawResponse: { returnUrl: safeReturnUrl } },
        });
      }

      const checkoutToken = signPayuCheckoutToken(txnid, beauticianId);
      const baseUrl = resolvePublicBaseUrl(req);
      const checkoutUrl = `${baseUrl}/api/v1/subscriptions/payu/checkout/${encodeURIComponent(
        txnid
      )}?token=${encodeURIComponent(checkoutToken)}`;

      res.status(201).json({
        success: true,
        data: {
          txnid,
          planMonths: plan.months,
          tier: plan.tier,
          amountInr: plan.totalInr,
          amountFormatted: `₹${plan.totalInr.toLocaleString('en-IN')}`,
          checkoutUrl,
          payuEnv: config.payu.env,
        },
      });
    } catch (error: any) {
      logger.error({ error }, 'Initiate PayU checkout failed');
      res.status(500).json({
        success: false,
        error: { message: error?.message || 'Could not initiate PayU payment.' },
      });
    }
  }

  static async servePayuCheckoutPage(req: Request, res: Response): Promise<void> {
    try {
      const txnid = String(req.params.txnid || '').trim();
      const token = String(req.query.token || '').trim();
      const verified = verifyPayuCheckoutToken(token);

      if (!verified || verified.txnid !== txnid) {
        sendPayuHtml(
          res,
          403,
          renderCallbackResultHtml({
            success: false,
            title: 'Session Expired',
            subtitle: 'This checkout link has expired. Please start payment again from the Shilpi app.',
          })
        );
        return;
      }

      if (!config.payu.merchantKey || !config.payu.merchantSalt) {
        sendPayuHtml(
          res,
          503,
          renderCallbackResultHtml({
            success: false,
            title: 'PayU Not Configured',
            subtitle: 'PayU gateway keys are missing on the server.',
          })
        );
        return;
      }

      await ensurePayuTransactionTable();

      const tx = await prisma.subscriptionTransaction.findUnique({
        where: { txnid },
        include: {
          beautician: {
            select: { id: true, ownerName: true, businessName: true, phone: true },
          },
        },
      });

      if (!tx || tx.beauticianId !== verified.beauticianId) {
        sendPayuHtml(
          res,
          404,
          renderCallbackResultHtml({
            success: false,
            title: 'Order Not Found',
            subtitle: 'Unable to find this subscription payment request.',
          })
        );
        return;
      }

      const savedReturnUrl = (tx.rawResponse as any)?.returnUrl;

      if (tx.status === 'success') {
        const endStr = tx.periodEnd
          ? new Date(tx.periodEnd).toLocaleDateString('en-GB', {
              day: '2-digit',
              month: 'short',
              year: 'numeric',
            })
          : undefined;
        sendPayuHtml(
          res,
          200,
          renderCallbackResultHtml({
            success: true,
            title: 'Already Paid',
            subtitle: 'Your Shilpi Pro subscription is already active.',
            txnid: tx.txnid,
            mihpayid: tx.mihpayid || undefined,
            amountInr: tx.amountInr,
            validUntil: endStr,
            returnUrl: savedReturnUrl,
          })
        );
        return;
      }

      if (tx.status !== 'pending') {
        sendPayuHtml(
          res,
          410,
          renderCallbackResultHtml({
            success: false,
            title: 'Checkout Link Closed',
            subtitle: 'This payment session has already closed. Please start a fresh checkout in Shilpi.',
            txnid: tx.txnid,
            returnUrl: savedReturnUrl,
          })
        );
        return;
      }

      const plan = SUBSCRIPTION_PLAN_CATALOG[tx.planMonths];
      const phone = extractTenDigitPhone(tx.beautician.phone);
      const firstname = sanitizePayuField(
        tx.beautician.ownerName || tx.beautician.businessName,
        'Shilpi Artist'
      ).slice(0, 50);
      const email = `studio.${phone}@shilpiapp.com`;
      const productinfo = sanitizePayuField(
        plan?.label || `Shilpi Pro ${tx.planMonths} Months`,
        'Shilpi Pro'
      );
      const udf1 = tx.beauticianId;
      const udf2 = String(tx.planMonths);

      const hash = generatePayuForwardHash({
        key: config.payu.merchantKey,
        txnid: tx.txnid,
        amount: tx.amountInr,
        productinfo,
        firstname,
        email,
        udf1,
        udf2,
        salt: config.payu.merchantSalt,
      });

      const baseUrl = resolvePublicBaseUrl(req);
      const callbackUrl = `${baseUrl}/api/v1/subscriptions/payu/callback`;

      const html = renderAutoSubmitCheckoutHtml({
        actionUrl: getPayuActionUrl(),
        planLabel: productinfo,
        amountInr: tx.amountInr,
        fields: {
          key: config.payu.merchantKey,
          txnid: tx.txnid,
          amount: tx.amountInr,
          productinfo,
          firstname,
          email,
          phone,
          surl: callbackUrl,
          furl: callbackUrl,
          udf1,
          udf2,
          hash,
        },
      });

      sendPayuHtml(res, 200, html);
    } catch (error) {
      logger.error({ error }, 'Serve PayU checkout page failed');
      sendPayuHtml(
        res,
        500,
        renderCallbackResultHtml({
          success: false,
          title: 'Checkout Error',
          subtitle: 'Could not prepare the PayU payment page. Please try again from Shilpi.',
        })
      );
    }
  }

  static async handlePayuCallback(req: Request, res: Response): Promise<void> {
    try {
      await ensurePayuTransactionTable();
      const payload = req.method === 'GET' ? req.query : req.body || {};

      const txnid = String(payload.txnid || '').trim();
      const postedKey = String(payload.key || '').trim();
      const postedStatus = String(payload.status || '').trim();
      const postedAmount = String(payload.amount || '').trim();
      const postedHash = String(payload.hash || '').trim();
      const mihpayid = payload.mihpayid ? String(payload.mihpayid).trim() : undefined;
      const mode = payload.mode ? String(payload.mode).trim() : undefined;
      const bankRefNum = payload.bank_ref_num ? String(payload.bank_ref_num).trim() : undefined;
      const errorMessage = String(payload.error_Message || payload.field9 || '').trim();

      if (!txnid) {
        sendPayuHtml(
          res,
          400,
          renderCallbackResultHtml({
            success: false,
            title: 'Invalid Payment Callback',
            subtitle: 'Missing transaction reference. Please return to the Shilpi app.',
          })
        );
        return;
      }

      const existing = await prisma.subscriptionTransaction.findUnique({
        where: { txnid },
      });

      if (!existing) {
        sendPayuHtml(
          res,
          404,
          renderCallbackResultHtml({
            success: false,
            title: 'Transaction Not Found',
            subtitle: 'This payment reference was not found in Shilpi.',
            txnid,
          })
        );
        return;
      }

      const savedReturnUrl = (existing.rawResponse as any)?.returnUrl;

      if (req.method === 'GET') {
        const endStr = existing.periodEnd
          ? new Date(existing.periodEnd).toLocaleDateString('en-GB', {
              day: '2-digit',
              month: 'short',
              year: 'numeric',
            })
          : undefined;
        sendPayuHtml(
          res,
          200,
          renderCallbackResultHtml({
            success: existing.status === 'success',
            title:
              existing.status === 'success'
                ? 'Shilpi Pro Activated!'
                : 'Payment Pending or Failed',
            subtitle:
              existing.status === 'success'
                ? 'Your payment has been confirmed and your Pro plan is active.'
                : existing.errorMessage || 'Please check status in the Shilpi app.',
            txnid: existing.txnid,
            mihpayid: existing.mihpayid || undefined,
            amountInr: existing.amountInr,
            validUntil: endStr,
            returnUrl: savedReturnUrl,
          })
        );
        return;
      }

      if (!config.payu.merchantKey || !config.payu.merchantSalt) {
        sendPayuHtml(
          res,
          503,
          renderCallbackResultHtml({
            success: false,
            title: 'Gateway Configuration Missing',
            subtitle: 'PayU keys are not configured on the server.',
            txnid,
            returnUrl: savedReturnUrl,
          })
        );
        return;
      }

      if (!safeEqualStrings(postedKey, config.payu.merchantKey)) {
        logger.warn({ txnid }, 'PayU callback merchant key mismatch');
        sendPayuHtml(
          res,
          403,
          renderCallbackResultHtml({
            success: false,
            title: 'Verification Failed',
            subtitle: 'Merchant verification failed. No changes were applied.',
            txnid,
            returnUrl: savedReturnUrl,
          })
        );
        return;
      }

      const postedUdf1 = String(payload.udf1 || '').trim();
      const postedUdf2 = String(payload.udf2 || '').trim();
      if (
        (postedUdf1 && !safeEqualStrings(postedUdf1, existing.beauticianId)) ||
        (postedUdf2 && !safeEqualStrings(postedUdf2, String(existing.planMonths)))
      ) {
        logger.warn({ txnid }, 'PayU callback tenant/plan binding mismatch');
        sendPayuHtml(
          res,
          403,
          renderCallbackResultHtml({
            success: false,
            title: 'Verification Failed',
            subtitle: 'Transaction binding verification failed.',
            txnid,
            returnUrl: savedReturnUrl,
          })
        );
        return;
      }

      const hashValid = verifyPayuResponseHash({
        salt: config.payu.merchantSalt,
        key: postedKey,
        txnid,
        amount: postedAmount,
        productinfo: String(payload.productinfo || ''),
        firstname: String(payload.firstname || ''),
        email: String(payload.email || ''),
        status: postedStatus,
        udf1: postedUdf1,
        udf2: postedUdf2,
        udf3: String(payload.udf3 || ''),
        udf4: String(payload.udf4 || ''),
        udf5: String(payload.udf5 || ''),
        additionalCharges: payload.additionalCharges
          ? String(payload.additionalCharges)
          : undefined,
        postedHash,
      });

      if (!hashValid) {
        logger.warn({ txnid }, 'PayU callback reverse hash mismatch');
        sendPayuHtml(
          res,
          403,
          renderCallbackResultHtml({
            success: false,
            title: 'Signature Mismatch',
            subtitle: 'Could not verify PayU payment signature.',
            txnid,
            returnUrl: savedReturnUrl,
          })
        );
        return;
      }

      if (Math.abs(Number(postedAmount) - Number(existing.amountInr)) > 0.01) {
        logger.error(
          { txnid, postedAmount, expectedAmount: existing.amountInr },
          'PayU callback amount mismatch'
        );
        sendPayuHtml(
          res,
          400,
          renderCallbackResultHtml({
            success: false,
            title: 'Amount Mismatch',
            subtitle: 'Payment amount did not match the selected plan.',
            txnid,
            returnUrl: savedReturnUrl,
          })
        );
        return;
      }

      // Dual defense-in-depth verification against PayU S2S verify_payment API
      if (postedStatus.toLowerCase() === 'success') {
        const s2s = await queryPayuTransactionS2S(txnid);
        if (s2s.reachable) {
          if (
            s2s.status !== 'success' ||
            s2s.amount === undefined ||
            Math.abs(s2s.amount - Number(existing.amountInr)) > 0.01 ||
            (s2s.mihpayid && mihpayid && !safeEqualStrings(s2s.mihpayid, mihpayid))
          ) {
            logger.error({ txnid, s2sStatus: s2s.status, s2sAmount: s2s.amount }, 'PayU S2S verification mismatch');
            sendPayuHtml(
              res,
              403,
              renderCallbackResultHtml({
                success: false,
                title: 'Verification Failed',
                subtitle: 'PayU server verification did not confirm this payment.',
                txnid,
                returnUrl: savedReturnUrl,
              })
            );
            return;
          }
        }
      }

      const clientIp = getClientIp(req);

      const finalized = await finalizePayuTransaction({
        txnid,
        payuStatus: postedStatus,
        mihpayid,
        paymentMode: mode,
        bankRefNum,
        errorMessage,
        rawResponse: payload,
        ipAddress: clientIp,
      });

      const isSuccess = finalized?.record.status === 'success';
      const validUntil = finalized?.subscription?.currentPeriodEnd
        ? new Date(finalized.subscription.currentPeriodEnd).toLocaleDateString('en-GB', {
            day: '2-digit',
            month: 'short',
            year: 'numeric',
          })
        : undefined;

      sendPayuHtml(
        res,
        200,
        renderCallbackResultHtml({
          success: isSuccess,
          title: isSuccess ? 'Shilpi Pro Activated!' : 'Payment Not Completed',
          subtitle: isSuccess
            ? `Your ${existing.planMonths}-month Shilpi Pro subscription is now active.`
            : errorMessage || 'Your payment was cancelled or failed. You can retry inside Shilpi.',
          txnid,
          mihpayid,
          amountInr: existing.amountInr,
          validUntil,
          returnUrl: savedReturnUrl,
        })
      );
    } catch (error) {
      logger.error({ error }, 'PayU callback handler failed');
      sendPayuHtml(
        res,
        500,
        renderCallbackResultHtml({
          success: false,
          title: 'Processing Error',
          subtitle: 'An error occurred while confirming payment. Check status inside the Shilpi app.',
        })
      );
    }
  }

  static async handlePayuWebhook(req: Request, res: Response): Promise<void> {
    try {
      await ensurePayuTransactionTable();
      const payload = req.body || {};
      const txnid = String(payload.txnid || payload.merchantTransactionId || '').trim();
      const rawMihpayid = payload.mihpayid || payload.payuId;
      const mihpayid = rawMihpayid ? String(rawMihpayid).trim() : undefined;
      const postedKey = String(payload.key || '').trim();
      const postedStatus = String(payload.status || '').trim();
      const postedAmount = String(payload.amount || '').trim();
      const postedHash = String(payload.hash || '').trim();

      logger.info({ txnid, mihpayid, postedStatus }, 'PayU webhook received');

      if ((!txnid && !mihpayid) || !config.payu.merchantKey || !config.payu.merchantSalt) {
        res.status(400).json({ success: false, message: 'Invalid webhook payload' });
        return;
      }

      if (postedKey && !safeEqualStrings(postedKey, config.payu.merchantKey)) {
        res.status(403).json({ success: false, message: 'Key mismatch' });
        return;
      }

      const existing = await prisma.subscriptionTransaction.findFirst({
        where: txnid ? { txnid } : { mihpayid },
      });
      if (!existing) {
        res.status(404).json({ success: false, message: 'Transaction not found' });
        return;
      }

      const eventStatus = `${postedStatus} ${String(payload.event || '')} ${String(
        payload.action || ''
      )}`.toLowerCase();
      const isReversalEvent =
        eventStatus.includes('refund') ||
        eventStatus.includes('chargeback') ||
        eventStatus.includes('dispute');

      const hashValid =
        postedHash && postedKey
          ? verifyPayuResponseHash({
              salt: config.payu.merchantSalt,
              key: postedKey,
              txnid: existing.txnid,
              amount: postedAmount,
              productinfo: String(payload.productinfo || ''),
              firstname: String(payload.firstname || ''),
              email: String(payload.email || ''),
              status: postedStatus,
              udf1: String(payload.udf1 || ''),
              udf2: String(payload.udf2 || ''),
              udf3: String(payload.udf3 || ''),
              udf4: String(payload.udf4 || ''),
              udf5: String(payload.udf5 || ''),
              additionalCharges: payload.additionalCharges
                ? String(payload.additionalCharges)
                : undefined,
              postedHash,
            })
          : false;

      const clientIp = getClientIp(req);

      if (isReversalEvent) {
        // Reversal/refund webhooks from PayU may omit standard checkout hash fields or send partial refund amount;
        // verify either valid SHA-512 hash OR authoritative S2S query showing non-success / matching mihpayid.
        const s2s = await queryPayuTransactionS2S(existing.txnid);
        const s2sConfirmsReversal =
          s2s.reachable &&
          (!existing.mihpayid || !s2s.mihpayid || safeEqualStrings(s2s.mihpayid, existing.mihpayid)) &&
          s2s.status !== 'success';

        if (!hashValid && !s2sConfirmsReversal) {
          logger.warn({ txnid: existing.txnid }, 'Unverified PayU refund/chargeback webhook rejected');
          res.status(403).json({ success: false, message: 'Invalid reversal signature or S2S status' });
          return;
        }

        const eventKind =
          eventStatus.includes('chargeback') || eventStatus.includes('dispute')
            ? 'chargeback'
            : 'refunded';
        await handlePayuRefundOrChargeback({
          txnid: existing.txnid,
          mihpayid,
          eventKind,
          reason: payload.error_Message ? String(payload.error_Message) : undefined,
          rawResponse: payload,
          ipAddress: clientIp,
        });
        res.status(200).json({ success: true });
        return;
      }

      if (!postedHash || !postedKey || !hashValid) {
        res.status(403).json({ success: false, message: 'Invalid signature' });
        return;
      }

      if (Math.abs(Number(postedAmount) - Number(existing.amountInr)) > 0.01) {
        res.status(400).json({ success: false, message: 'Amount mismatch' });
        return;
      }

      if (postedStatus.toLowerCase() === 'success') {
        const s2s = await queryPayuTransactionS2S(existing.txnid);
        if (
          s2s.reachable &&
          (s2s.status !== 'success' ||
            s2s.amount === undefined ||
            Math.abs(s2s.amount - Number(existing.amountInr)) > 0.01 ||
            (s2s.mihpayid && mihpayid && !safeEqualStrings(s2s.mihpayid, mihpayid)))
        ) {
          res.status(403).json({ success: false, message: 'S2S verification failed' });
          return;
        }
      }

      await finalizePayuTransaction({
        txnid: existing.txnid,
        payuStatus: postedStatus,
        mihpayid,
        paymentMode: payload.mode ? String(payload.mode) : undefined,
        bankRefNum: payload.bank_ref_num ? String(payload.bank_ref_num) : undefined,
        errorMessage: payload.error_Message ? String(payload.error_Message) : undefined,
        rawResponse: payload,
        ipAddress: clientIp,
      });

      res.status(200).json({ success: true });
    } catch (error) {
      logger.error({ error }, 'PayU webhook failed');
      res.status(500).json({ success: false, message: 'Internal server error' });
    }
  }

  static async getPayuTransactionStatus(req: Request, res: Response): Promise<void> {
    try {
      const beauticianId = req.beauticianId!;
      const txnid = String(req.params.txnid || '').trim();
      if (!txnid) {
        res.status(400).json({ success: false, error: { message: 'Transaction ID required.' } });
        return;
      }

      await ensurePayuTransactionTable();

      let tx = await prisma.subscriptionTransaction.findFirst({
        where: { txnid, beauticianId },
      });

      if (!tx) {
        res.status(404).json({ success: false, error: { message: 'Transaction not found.' } });
        return;
      }

      if (tx.status === 'pending') {
        await verifyPendingTransactionWithPayu(txnid);
        tx = await prisma.subscriptionTransaction.findFirst({
          where: { txnid, beauticianId },
        });
      }

      const [subscription, summary] = await Promise.all([
        prisma.subscription.findUnique({ where: { beauticianId } }),
        SubscriptionService.getStudioSummary(beauticianId),
      ]);

      res.status(200).json({
        success: true,
        data: {
          txnid: tx?.txnid,
          mihpayid: tx?.mihpayid,
          status: tx?.status || 'pending',
          planMonths: tx?.planMonths,
          amountInr: tx ? Number(tx.amountInr) : 0,
          paymentMode: tx?.paymentMode,
          errorMessage: tx?.errorMessage,
          paidAt: tx?.paidAt,
          periodStart: tx?.periodStart || subscription?.currentPeriodStart || null,
          periodEnd: tx?.periodEnd || subscription?.currentPeriodEnd || null,
          subscription,
          subscriptionSummary: summary,
        },
      });
    } catch (error) {
      logger.error({ error }, 'Get PayU status failed');
      res.status(500).json({ success: false, error: { message: 'Internal server error' } });
    }
  }

  static async getHistory(req: Request, res: Response): Promise<void> {
    try {
      const beauticianId = req.beauticianId!;
      await ensurePayuTransactionTable();

      const recentPending = await prisma.subscriptionTransaction.findMany({
        where: {
          beauticianId,
          status: 'pending',
          createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
        },
        orderBy: { createdAt: 'desc' },
        take: 3,
        select: { txnid: true },
      });

      for (const pending of recentPending) {
        await verifyPendingTransactionWithPayu(pending.txnid);
      }

      const rows = await prisma.subscriptionTransaction.findMany({
        where: { beauticianId },
        orderBy: { createdAt: 'desc' },
        take: 25,
      });

      res.status(200).json({
        success: true,
        data: rows.map((r) => ({
          id: r.id,
          txnid: r.txnid,
          mihpayid: r.mihpayid,
          planMonths: r.planMonths,
          tier: r.tier,
          amountInr: Number(r.amountInr),
          status: r.status,
          paymentMode: r.paymentMode,
          periodStart: r.periodStart,
          periodEnd: r.periodEnd,
          paidAt: r.paidAt,
          createdAt: r.createdAt,
        })),
      });
    } catch (error) {
      logger.error({ error }, 'List subscription history failed');
      res.status(500).json({ success: false, error: { message: 'Internal server error' } });
    }
  }
}

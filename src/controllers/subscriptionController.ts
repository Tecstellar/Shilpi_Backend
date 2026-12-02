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

function formatInrDisplay(rawAmount: string): string {
  const num = Number(rawAmount);
  if (!Number.isFinite(num)) return escapeHtml(rawAmount);
  return num.toLocaleString('en-IN', {
    minimumFractionDigits: Number.isInteger(num) ? 0 : 2,
    maximumFractionDigits: 2,
  });
}

function renderAutoSubmitCheckoutHtml(params: {
  actionUrl: string;
  fields: Record<string, string>;
  planLabel: string;
  amountInr: string;
  txnid?: string;
}): string {
  const inputs = Object.entries(params.fields)
    .map(
      ([k, v]) =>
        `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}" />`
    )
    .join('\n');
  const displayAmount = formatInrDisplay(params.amountInr);
  const safeTxnid = params.txnid ? escapeHtml(params.txnid) : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
  <title>Checkout — ${escapeHtml(params.planLabel)} | Shilpi</title>
  <style>
    :root {
      --bg: #111115;
      --surface: #191920;
      --surface-elevated: #21212a;
      --border: rgba(255, 255, 255, 0.09);
      --border-strong: rgba(255, 255, 255, 0.16);
      --ink: #f7f6f9;
      --ink-muted: #a6a4b0;
      --accent: #e12d6c;
      --accent-soft: rgba(225, 45, 108, 0.14);
      --accent-highlight: #ff5c94;
      --success: #22c55e;
    }
    * { box-sizing: border-box; }
    ::selection { background: var(--accent); color: #ffffff; }
    body {
      margin: 0;
      min-height: 100dvh;
      font-family: -apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Segoe UI', Roboto, sans-serif;
      background:
        radial-gradient(620px 380px at 85% 8%, rgba(225, 45, 108, 0.14), transparent 65%),
        radial-gradient(520px 360px at 10% 92%, rgba(225, 45, 108, 0.08), transparent 60%),
        var(--bg);
      color: var(--ink);
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
      -webkit-font-smoothing: antialiased;
    }
    .shell {
      width: 100%;
      max-width: 416px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 20px;
      padding: 28px 24px 24px;
      box-shadow: 0 24px 56px -12px rgba(5, 5, 10, 0.65);
      opacity: 0;
      transform: translateY(14px) scale(0.985);
      animation: cardEnter 480ms cubic-bezier(0.16, 1, 0.3, 1) forwards;
    }
    .topbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 24px;
    }
    .brand {
      display: inline-flex;
      align-items: center;
      gap: 10px;
    }
    .brand-mark {
      width: 34px;
      height: 34px;
      border-radius: 10px;
      background: var(--accent-soft);
      border: 1px solid rgba(225, 45, 108, 0.35);
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }
    .brand-name {
      font-size: 15px;
      font-weight: 700;
      letter-spacing: -0.02em;
      color: var(--ink);
    }
    .secure-badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 5px 10px;
      border-radius: 999px;
      background: rgba(34, 197, 94, 0.1);
      border: 1px solid rgba(34, 197, 94, 0.28);
      color: #86efac;
      font-size: 11px;
      font-weight: 600;
      letter-spacing: 0.01em;
    }
    .dot-live {
      width: 6px;
      height: 6px;
      border-radius: 999px;
      background: var(--success);
      animation: pulseLive 1.8s ease-in-out infinite;
    }
    h1 {
      margin: 0;
      font-size: 22px;
      font-weight: 700;
      letter-spacing: -0.025em;
      line-height: 1.25;
      color: var(--ink);
    }
    .subcopy {
      margin: 8px 0 0;
      font-size: 13.5px;
      line-height: 1.5;
      color: var(--ink-muted);
    }
    .amount-panel {
      margin-top: 22px;
      padding: 18px;
      border-radius: 14px;
      background: var(--surface-elevated);
      border: 1px solid var(--border);
    }
    .amount-row {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 12px;
    }
    .amount-value {
      font-size: 32px;
      font-weight: 800;
      letter-spacing: -0.03em;
      font-variant-numeric: tabular-nums;
      color: var(--ink);
    }
    .gst-pill {
      font-size: 11px;
      font-weight: 600;
      color: var(--ink-muted);
      background: rgba(255, 255, 255, 0.05);
      border: 1px solid var(--border);
      padding: 4px 8px;
      border-radius: 6px;
      white-space: nowrap;
    }
    .meta-line {
      margin-top: 12px;
      padding-top: 12px;
      border-top: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      font-size: 12px;
      color: var(--ink-muted);
    }
    .meta-ref {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 11.5px;
      color: var(--ink);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      max-width: 210px;
    }
    .bridge {
      margin: 22px 0 20px;
      display: flex;
      align-items: center;
      gap: 12px;
    }
    .node {
      width: 38px;
      height: 38px;
      border-radius: 11px;
      background: var(--surface-elevated);
      border: 1px solid var(--border-strong);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }
    .node-payu {
      border-color: rgba(34, 197, 94, 0.35);
      background: rgba(34, 197, 94, 0.09);
    }
    .track {
      position: relative;
      flex: 1;
      height: 4px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.08);
      overflow: hidden;
    }
    .track-beam {
      position: absolute;
      inset: 0;
      width: 48%;
      border-radius: 999px;
      background: linear-gradient(90deg, transparent, var(--accent-highlight), #ffffff);
      animation: beamSlide 1.35s cubic-bezier(0.4, 0, 0.2, 1) infinite;
    }
    .btn {
      position: relative;
      overflow: hidden;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 10px;
      width: 100%;
      min-height: 48px;
      padding: 13px 20px;
      border: 1px solid rgba(255, 255, 255, 0.14);
      border-radius: 12px;
      background: var(--accent);
      color: #ffffff;
      font-size: 14px;
      font-weight: 700;
      letter-spacing: 0.01em;
      cursor: pointer;
      box-shadow: 0 10px 24px -6px rgba(225, 45, 108, 0.45);
      transition: transform 140ms cubic-bezier(0.16, 1, 0.3, 1), background-color 160ms ease, opacity 160ms ease;
    }
    .btn:hover { background: #ec3977; }
    .btn:active { transform: translateY(1px) scale(0.985); }
    .btn:focus-visible { outline: 2px solid #ffffff; outline-offset: 2px; }
    .btn[data-submitting="true"] { opacity: 0.92; cursor: wait; }
    .btn::after {
      content: '';
      position: absolute;
      inset: 0;
      background: linear-gradient(105deg, transparent 35%, rgba(255, 255, 255, 0.22) 50%, transparent 65%);
      transform: translateX(-110%);
      animation: btnSheen 2.4s ease-in-out 0.4s infinite;
    }
    .spinner {
      width: 16px;
      height: 16px;
      border: 2px solid rgba(255, 255, 255, 0.32);
      border-top-color: #ffffff;
      border-radius: 999px;
      display: none;
      animation: spin 750ms linear infinite;
    }
    .btn[data-submitting="true"] .spinner { display: inline-block; }
    .btn[data-submitting="true"] .arrow { display: none; }
    .methods {
      margin-top: 16px;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 14px;
      font-size: 11.5px;
      color: var(--ink-muted);
    }
    .sep {
      width: 3px;
      height: 3px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.24);
    }
    @keyframes cardEnter {
      to { opacity: 1; transform: translateY(0) scale(1); }
    }
    @keyframes beamSlide {
      0% { transform: translateX(-110%); }
      100% { transform: translateX(230%); }
    }
    @keyframes btnSheen {
      0%, 55% { transform: translateX(-110%); }
      100% { transform: translateX(120%); }
    }
    @keyframes pulseLive {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.45; transform: scale(0.8); }
    }
    @keyframes spin {
      to { transform: rotate(360deg); }
    }
    @media (prefers-reduced-motion: reduce) {
      .shell { animation: none; opacity: 1; transform: none; }
      .dot-live, .track-beam, .btn::after { animation: none; }
      .track-beam { width: 100%; opacity: 0.55; }
      .btn { transition: opacity 150ms ease; }
      .btn:active { transform: none; }
    }
  </style>
</head>
<body>
  <main class="shell">
    <div class="topbar">
      <div class="brand">
        <span class="brand-mark" aria-hidden="true">
          <svg width="18" height="18" viewBox="0 0 100 100" fill="none">
            <path d="M 12 0 L 58.7 0 L 45.1 13.6 L 13.6 13.6 L 13.6 86.4 L 86.4 86.4 L 86.4 54.9 L 100 41.3 L 100 88 A 12 12 0 0 1 88 100 L 12 100 A 12 12 0 0 1 0 88 L 0 12 A 12 12 0 0 1 12 0 Z" fill="#ff5c94"/>
            <path d="M 22.7 58.5 L 22.7 77.3 L 41.5 77.3 A 24 24 0 0 0 22.7 58.5 Z" fill="#ff5c94"/>
            <path d="M 30.2 51.7 L 70.2 11.7 A 15.5 15.5 0 0 1 88.2 29.7 L 48.4 69.5 A 15.5 15.5 0 0 0 30.2 51.7 Z" fill="#ff5c94"/>
            <path d="M 75.6 6.4 A 15.5 15.5 0 0 1 93.6 24.4 A 12.8 12.8 0 0 0 75.6 6.4 Z" fill="#ff5c94"/>
          </svg>
        </span>
        <span class="brand-name">Shilpi Studio</span>
      </div>
      <span class="secure-badge">
        <span class="dot-live" aria-hidden="true"></span>
        256-bit TLS
      </span>
    </div>

    <h1>${escapeHtml(params.planLabel)}</h1>
    <p class="subcopy" id="statusCopy">Preparing encrypted handoff to PayU checkout...</p>

    <section class="amount-panel" aria-label="Order summary">
      <div class="amount-row">
        <span class="amount-value">&#8377;${displayAmount}</span>
        <span class="gst-pill">Incl. 18% GST</span>
      </div>
      ${
        safeTxnid
          ? `<div class="meta-line"><span>Order Ref</span><span class="meta-ref">${safeTxnid}</span></div>`
          : ''
      }
    </section>

    <div class="bridge" aria-hidden="true">
      <div class="node">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#ff5c94" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect>
          <path d="M7 11V7a5 5 0 0 1 10 0v4"></path>
        </svg>
      </div>
      <div class="track"><div class="track-beam"></div></div>
      <div class="node node-payu">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#4ade80" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"></path>
          <path d="m9 12 2 2 4-4"></path>
        </svg>
      </div>
    </div>

    <form id="payuCheckoutForm" method="POST" action="${escapeHtml(params.actionUrl)}">
      ${inputs}
      <button type="submit" id="proceedBtn" class="btn">
        <span class="spinner" aria-hidden="true"></span>
        <span id="btnLabel">Proceed to PayU</span>
        <svg class="arrow" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M5 12h14"></path>
          <path d="m12 5 7 7-7 7"></path>
        </svg>
      </button>
    </form>

    <div class="methods">
      <span>UPI</span>
      <span class="sep" aria-hidden="true"></span>
      <span>Cards</span>
      <span class="sep" aria-hidden="true"></span>
      <span>NetBanking</span>
      <span class="sep" aria-hidden="true"></span>
      <span>PayU India</span>
    </div>
  </main>

  <script>
    (function () {
      var form = document.getElementById('payuCheckoutForm');
      var btn = document.getElementById('proceedBtn');
      var label = document.getElementById('btnLabel');
      var copy = document.getElementById('statusCopy');
      var submitted = false;

      function triggerPayu() {
        if (!form || submitted) return;
        submitted = true;
        if (btn) btn.setAttribute('data-submitting', 'true');
        if (label) label.textContent = 'Opening PayU Checkout...';
        if (copy) copy.textContent = 'Redirecting your browser to PayU India...';
        form.submit();
      }

      if (form) {
        form.addEventListener('submit', function () {
          submitted = true;
          if (btn) btn.setAttribute('data-submitting', 'true');
          if (label) label.textContent = 'Opening PayU Checkout...';
        });
      }

      setTimeout(triggerPayu, 900);
    })();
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
  const statusColor = params.success ? '#16a34a' : '#dc2626';
  const statusSoft = params.success ? 'rgba(22, 163, 74, 0.12)' : 'rgba(220, 38, 38, 0.12)';
  const statusBorder = params.success ? 'rgba(22, 163, 74, 0.3)' : 'rgba(220, 38, 38, 0.3)';
  const deepLinkUrl = buildPayuResultDeepLink(
    params.returnUrl || 'shilpi://subscription/result',
    params.txnid,
    params.success
  );
  const displayAmount = params.amountInr ? formatInrDisplay(params.amountInr) : '';
  const hasMeta = Boolean(displayAmount || params.validUntil || params.txnid || params.mihpayid);

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
  <title>${escapeHtml(params.title)} — Shilpi</title>
  <style>
    * { box-sizing: border-box; }
    ::selection { background: #e12d6c; color: #ffffff; }
    body {
      margin: 0;
      min-height: 100dvh;
      font-family: -apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Segoe UI', Roboto, sans-serif;
      background:
        radial-gradient(560px 360px at 80% 10%, rgba(225, 45, 108, 0.14), transparent 65%),
        #111115;
      color: #f7f6f9;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
      -webkit-font-smoothing: antialiased;
    }
    .card {
      width: 100%;
      max-width: 412px;
      background: #191920;
      border: 1px solid rgba(255, 255, 255, 0.09);
      border-radius: 20px;
      padding: 28px 24px 24px;
      box-shadow: 0 24px 56px -12px rgba(5, 5, 10, 0.65);
      opacity: 0;
      transform: translateY(14px) scale(0.985);
      animation: enter 460ms cubic-bezier(0.16, 1, 0.3, 1) forwards;
    }
    .status-icon {
      width: 48px;
      height: 48px;
      border-radius: 14px;
      background: ${statusSoft};
      border: 1px solid ${statusBorder};
      display: inline-flex;
      align-items: center;
      justify-content: center;
      margin-bottom: 18px;
    }
    h1 {
      margin: 0;
      font-size: 22px;
      font-weight: 700;
      letter-spacing: -0.025em;
      color: #f7f6f9;
    }
    p {
      margin: 8px 0 0;
      font-size: 13.5px;
      color: #a6a4b0;
      line-height: 1.5;
    }
    .meta {
      margin-top: 20px;
      background: #21212a;
      border: 1px solid rgba(255, 255, 255, 0.08);
      border-radius: 14px;
      padding: 14px 16px;
      font-size: 12.5px;
    }
    .row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      padding: 6px 0;
    }
    .row + .row {
      border-top: 1px solid rgba(255, 255, 255, 0.06);
    }
    .lbl { color: #a6a4b0; font-weight: 500; }
    .val {
      font-weight: 600;
      color: #f7f6f9;
      text-align: right;
      word-break: break-all;
      font-variant-numeric: tabular-nums;
    }
    .openBtn {
      display: flex;
      align-items: center;
      justify-content: center;
      width: 100%;
      min-height: 48px;
      margin-top: 22px;
      background: #e12d6c;
      border: 1px solid rgba(255, 255, 255, 0.14);
      color: #ffffff;
      text-decoration: none;
      font-weight: 700;
      font-size: 14px;
      border-radius: 12px;
      box-shadow: 0 10px 24px -6px rgba(225, 45, 108, 0.45);
      transition: transform 140ms cubic-bezier(0.16, 1, 0.3, 1), background-color 160ms ease;
    }
    .openBtn:hover { background: #ec3977; }
    .openBtn:active { transform: translateY(1px) scale(0.985); }
    .note {
      margin-top: 12px;
      text-align: center;
      font-size: 12px;
      color: #a6a4b0;
    }
    @keyframes enter {
      to { opacity: 1; transform: translateY(0) scale(1); }
    }
    @media (prefers-reduced-motion: reduce) {
      .card { animation: none; opacity: 1; transform: none; }
      .openBtn:active { transform: none; }
    }
  </style>
</head>
<body>
  <main class="card">
    <div class="status-icon" aria-hidden="true">
      ${
        params.success
          ? `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="${statusColor}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>`
          : `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="${statusColor}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 8v5"/><path d="M12 16h.01"/></svg>`
      }
    </div>
    <h1>${escapeHtml(params.title)}</h1>
    <p>${escapeHtml(params.subtitle)}</p>
    ${
      hasMeta
        ? `<section class="meta" aria-label="Payment details">
      ${displayAmount ? `<div class="row"><span class="lbl">Amount</span><span class="val">&#8377;${displayAmount}</span></div>` : ''}
      ${params.validUntil ? `<div class="row"><span class="lbl">Pro Valid Until</span><span class="val">${escapeHtml(params.validUntil)}</span></div>` : ''}
      ${params.txnid ? `<div class="row"><span class="lbl">Order Ref</span><span class="val">${escapeHtml(params.txnid)}</span></div>` : ''}
      ${params.mihpayid ? `<div class="row"><span class="lbl">PayU Ref</span><span class="val">${escapeHtml(params.mihpayid)}</span></div>` : ''}
    </section>`
        : ''
    }
    <a class="openBtn" href="${escapeHtml(deepLinkUrl)}">Return to Shilpi App</a>
    <div class="note">Returning to Shilpi automatically...</div>
  </main>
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
        txnid: tx.txnid,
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

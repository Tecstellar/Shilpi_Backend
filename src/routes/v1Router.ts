import { Router } from 'express';
import { AuthController } from '../controllers/authController.js';
import { CustomerAuthController } from '../controllers/customerAuthController.js';
import { QrPairingController } from '../controllers/qrPairingController.js';
import { BookingController } from '../controllers/bookingController.js';
import { ClientController } from '../controllers/clientController.js';
import { DashboardController } from '../controllers/dashboardController.js';
import { ExpenseController } from '../controllers/expenseController.js';
import { GalleryController } from '../controllers/galleryController.js';
import { HealthController } from '../controllers/healthController.js';
import { PackageController } from '../controllers/packageController.js';
import { ReminderController } from '../controllers/reminderController.js';
import { DiscoveryController } from '../controllers/discoveryController.js';
import { AdminController } from '../controllers/adminController.js';
import { ConsoleOperationsController } from '../controllers/consoleOperationsController.js';
import { TelemetryController } from '../controllers/telemetryController.js';
import { SubscriptionController } from '../controllers/subscriptionController.js';
import { EngagementController } from '../controllers/engagementController.js';
import { authenticateToken, authenticateCustomerToken, authenticateAdmin } from '../middleware/authMiddleware.js';
import { createRateLimiter } from '../middleware/rateLimitMiddleware.js';

const otpSendLimiter = createRateLimiter({
  windowMs: 10 * 60 * 1000,
  maxRequests: 25,
  keyPrefix: 'otp_send',
  message: 'Too many OTP requests from this network. Please wait a few minutes.',
});

const authActionLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 30,
  keyPrefix: 'auth_action',
  message: 'Too many authentication attempts. Please wait 15 minutes and try again.',
});

const consoleAuthLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 25,
  keyPrefix: 'console_auth',
  message: 'Too many console sign-in attempts. Please wait 15 minutes and try again.',
});

const qrPublicLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  maxRequests: 90,
  keyPrefix: 'qr_public',
  message: 'Too many QR pairing polls. Please slow down.',
});

const discoveryLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  maxRequests: 120,
  keyPrefix: 'discovery',
  message: 'Too many discovery search requests. Please wait a moment.',
});

const telemetryLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  maxRequests: 120,
  keyPrefix: 'telemetry',
  message: 'Telemetry rate limit exceeded.',
});

const payuInitiateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 15,
  keyPrefix: 'payu_init',
  message: 'Too many payment checkout attempts. Please wait a few minutes and try again.',
});

const payuCallbackLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 60,
  keyPrefix: 'payu_cb',
  message: 'Too many payment callback requests.',
});

const payuStatusLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 180,
  keyPrefix: 'payu_status',
  message: 'Too many payment status checks. Please wait briefly.',
});

export const v1Router = Router();

// 1. Healthcheck
v1Router.get('/healthz', HealthController.check);

// 1.1 Public Customer Discovery: Find Nearest Beautician & Lightweight Summary
v1Router.get('/discovery/summary', discoveryLimiter, DiscoveryController.getSummary);
v1Router.get('/discovery/beauticians', discoveryLimiter, DiscoveryController.getNearestBeauticians);

// 2. Authentication & Verification
v1Router.post('/auth/otp/send', otpSendLimiter, AuthController.sendOtp);
v1Router.post('/auth/otp/verify', authActionLimiter, AuthController.verifyOtp);
v1Router.post('/auth/register', authActionLimiter, AuthController.register);
v1Router.post('/auth/refresh', authActionLimiter, AuthController.refresh);
v1Router.post('/auth/logout', authActionLimiter, AuthController.logout);
v1Router.get('/auth/me', authenticateToken, AuthController.me);
v1Router.patch('/auth/me', authenticateToken, AuthController.updateMe);
v1Router.delete('/auth/account', authenticateToken, AuthController.deleteAccount);

// 2.1 Customer Discovery Accounts ("I'm looking for a beautician")
v1Router.post('/customer-auth/otp/send', otpSendLimiter, CustomerAuthController.sendOtp);
v1Router.post('/customer-auth/otp/verify', authActionLimiter, CustomerAuthController.verifyOtp);
v1Router.post('/customer-auth/register', authActionLimiter, CustomerAuthController.register);
v1Router.get('/customer-auth/me', authenticateCustomerToken, CustomerAuthController.me);
v1Router.patch('/customer-auth/me', authenticateCustomerToken, CustomerAuthController.updateMe);
v1Router.post('/customer-auth/logout', authenticateCustomerToken, CustomerAuthController.logout);

// 3. WhatsApp-Style Web Terminal QR Pairing (Authorized by Mobile)
v1Router.post('/auth/qr/session', qrPublicLimiter, QrPairingController.createSession);
v1Router.get('/auth/qr/status', qrPublicLimiter, QrPairingController.getStatus);
v1Router.post('/auth/qr/authorize', authenticateToken, QrPairingController.authorize);

// 4. Authenticated Studio Overview & Subscriptions (PayU Checkout + Limits)
v1Router.get('/dashboard/overview', authenticateToken, DashboardController.getOverview);
v1Router.get('/subscriptions/limits', authenticateToken, SubscriptionController.getLimits);
v1Router.get('/subscriptions/history', authenticateToken, SubscriptionController.getHistory);
v1Router.post('/subscriptions/payu/initiate', authenticateToken, payuInitiateLimiter, SubscriptionController.initiatePayuCheckout);
v1Router.get('/subscriptions/payu/checkout/:txnid', payuCallbackLimiter, SubscriptionController.servePayuCheckoutPage);
v1Router.post('/subscriptions/payu/callback', payuCallbackLimiter, SubscriptionController.handlePayuCallback);
v1Router.get('/subscriptions/payu/callback', payuCallbackLimiter, SubscriptionController.handlePayuCallback);
v1Router.post('/subscriptions/payu/webhook', payuCallbackLimiter, SubscriptionController.handlePayuWebhook);
v1Router.get('/subscriptions/payu/status/:txnid', authenticateToken, payuStatusLimiter, SubscriptionController.getPayuTransactionStatus);

// 5. Clients CRM
v1Router.get('/clients', authenticateToken, ClientController.list);
v1Router.post('/clients', authenticateToken, ClientController.create);
v1Router.post('/clients/import', authenticateToken, ClientController.bulkImport);
v1Router.patch('/clients/:id', authenticateToken, ClientController.update);
v1Router.patch('/clients/:id/vip', authenticateToken, ClientController.updateVip);
v1Router.patch('/clients/:id/status', authenticateToken, ClientController.updateStatus);

// 6. Bookings & Orders
v1Router.get('/bookings', authenticateToken, BookingController.list);
v1Router.post('/bookings', authenticateToken, BookingController.create);
v1Router.patch('/bookings/:id/status', authenticateToken, BookingController.updateStatus);
v1Router.post('/bookings/:id/pay', authenticateToken, BookingController.recordPayment);

// 7. Portfolio Gallery (3-5 Photo Looks + Streaks)
v1Router.get('/gallery', authenticateToken, GalleryController.list);
v1Router.post('/gallery', authenticateToken, GalleryController.create);
v1Router.patch('/gallery/:id', authenticateToken, GalleryController.update);
v1Router.delete('/gallery/:id', authenticateToken, GalleryController.remove);

// 8. Studio Expenses
v1Router.get('/expenses', authenticateToken, ExpenseController.list);
v1Router.post('/expenses', authenticateToken, ExpenseController.create);
v1Router.patch('/expenses/:id', authenticateToken, ExpenseController.update);
v1Router.delete('/expenses/:id', authenticateToken, ExpenseController.remove);

// 9. Studio Reminders
v1Router.get('/reminders', authenticateToken, ReminderController.list);
v1Router.post('/reminders', authenticateToken, ReminderController.create);
v1Router.patch('/reminders/:id', authenticateToken, ReminderController.update);
v1Router.delete('/reminders/:id', authenticateToken, ReminderController.remove);

// 10. Studio Service Packages
v1Router.get('/packages', authenticateToken, PackageController.list);
v1Router.post('/packages', authenticateToken, PackageController.create);
v1Router.patch('/packages/:id', authenticateToken, PackageController.update);
v1Router.delete('/packages/:id', authenticateToken, PackageController.remove);

// 11. Mobile Telemetry & Crash Reporting
v1Router.post('/telemetry/event', telemetryLimiter, TelemetryController.recordEvent);
v1Router.post('/telemetry/bug', telemetryLimiter, TelemetryController.recordBug);

// 12. Shilpi Operations Console & Admin Dashboard Endpoints (Protected by Admin Auth)
v1Router.get('/admin/bootstrap', authenticateAdmin, AdminController.getBootstrap);
v1Router.get('/admin/founder-metrics', authenticateAdmin, AdminController.getFounderMetrics);
v1Router.get('/admin/shops', authenticateAdmin, AdminController.getShops);
v1Router.get('/admin/shops/:id/details', authenticateAdmin, AdminController.getShopDetails);
v1Router.get('/admin/bookings', authenticateAdmin, AdminController.getBookings);
v1Router.get('/admin/incomplete-signups', authenticateAdmin, AdminController.getIncompleteSignups);
v1Router.delete('/admin/incomplete-signups/:id', authenticateAdmin, AdminController.deleteIncompleteSignup);
v1Router.get('/admin/deleted-users', authenticateAdmin, AdminController.getDeletedUsers);
v1Router.get('/admin/activity-logs', authenticateAdmin, AdminController.getActivityLogs);
v1Router.get('/admin/telemetry', authenticateAdmin, AdminController.getTouchTelemetry);
v1Router.get('/admin/app-bugs', authenticateAdmin, AdminController.getAppBugs);
v1Router.patch('/admin/app-bugs/:id', authenticateAdmin, AdminController.updateAppBugStatus);

// 13. Console Users, Ad Spend Ledger, Call Logs, and Subscription Management
v1Router.get('/admin/console-users', authenticateAdmin, ConsoleOperationsController.listConsoleUsers);
v1Router.post('/admin/console-users', authenticateAdmin, ConsoleOperationsController.createConsoleUser);
v1Router.post('/admin/console-users/reset-password', authenticateAdmin, consoleAuthLimiter, ConsoleOperationsController.resetConsolePassword);
v1Router.post('/admin/console-auth/verify', authenticateAdmin, consoleAuthLimiter, ConsoleOperationsController.verifyConsoleLogin);
v1Router.get('/admin/ad-spend', authenticateAdmin, ConsoleOperationsController.listAdSpend);
v1Router.put('/admin/ad-spend', authenticateAdmin, ConsoleOperationsController.upsertAdSpend);
v1Router.get('/admin/call-logs', authenticateAdmin, ConsoleOperationsController.listCallLogs);
v1Router.post('/admin/call-logs', authenticateAdmin, ConsoleOperationsController.createCallLog);
v1Router.patch('/admin/shops/:id/subscription', authenticateAdmin, ConsoleOperationsController.upgradeShopSubscription);
v1Router.patch('/admin/shops/:id', authenticateAdmin, ConsoleOperationsController.updateShopProfile);
v1Router.delete('/admin/shops/:id', authenticateAdmin, ConsoleOperationsController.deleteShopAccount);

// 14. Engagement (In-App Popups, Push Broadcasts, Scheduled Delivery) & Support Desk
v1Router.get('/engagement/assets/:id', EngagementController.serveAsset);
v1Router.post('/engagement/push-token', authenticateToken, EngagementController.registerPushToken);
v1Router.get('/engagement/popups/active', authenticateToken, EngagementController.getActivePopupsForMerchant);
v1Router.post('/engagement/popups/:id/ack', authenticateToken, EngagementController.acknowledgePopup);
v1Router.get('/notifications', authenticateToken, EngagementController.listMerchantNotifications);
v1Router.patch('/notifications/read', authenticateToken, EngagementController.markNotificationsRead);
v1Router.get('/support/tickets', authenticateToken, EngagementController.listMySupportTickets);
v1Router.post('/support/tickets', authenticateToken, EngagementController.createSupportTicket);
v1Router.post('/support/tickets/:id/ack-popup', authenticateToken, EngagementController.acknowledgeSupportReplyPopup);

v1Router.get('/admin/engagement/overview', authenticateAdmin, EngagementController.getAdminOverview);
v1Router.post('/admin/engagement/upload', authenticateAdmin, EngagementController.uploadAsset);
v1Router.post('/admin/engagement/popups', authenticateAdmin, EngagementController.createPopup);
v1Router.patch('/admin/engagement/popups/:id', authenticateAdmin, EngagementController.updatePopup);
v1Router.delete('/admin/engagement/popups/:id', authenticateAdmin, EngagementController.deletePopup);
v1Router.post('/admin/engagement/broadcasts', authenticateAdmin, EngagementController.createBroadcast);
v1Router.patch('/admin/engagement/broadcasts/:id/cancel', authenticateAdmin, EngagementController.cancelBroadcast);
v1Router.delete('/admin/engagement/broadcasts/:id', authenticateAdmin, EngagementController.deleteBroadcast);

v1Router.get('/admin/support/tickets', authenticateAdmin, EngagementController.listAdminSupportTickets);
v1Router.post('/admin/support/tickets/:id/reply', authenticateAdmin, EngagementController.replySupportTicket);
v1Router.patch('/admin/support/tickets/:id', authenticateAdmin, EngagementController.updateSupportTicketStatus);

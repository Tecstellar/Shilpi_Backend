-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "BeauticianStatus" AS ENUM ('active', 'suspended', 'pending_verification');

-- CreateEnum
CREATE TYPE "ThemeType" AS ENUM ('signature', 'mehendi', 'kumkum', 'indigo');

-- CreateEnum
CREATE TYPE "Role" AS ENUM ('owner', 'staff', 'admin');

-- CreateEnum
CREATE TYPE "BookingStatus" AS ENUM ('enquiry', 'confirmed', 'in_progress', 'completed', 'cancelled');

-- CreateEnum
CREATE TYPE "ServiceType" AS ENUM ('bridal', 'hair', 'makeup', 'skincare', 'mehendi', 'combo');

-- CreateEnum
CREATE TYPE "ExpenseCategory" AS ENUM ('cosmetics', 'hair_products', 'saree_materials', 'rent', 'utilities', 'travel', 'salary', 'marketing', 'other');

-- CreateEnum
CREATE TYPE "PaymentMode" AS ENUM ('cash', 'upi', 'card', 'bank_transfer');

-- CreateEnum
CREATE TYPE "PaymentStatus" AS ENUM ('initiated', 'successful', 'failed', 'refunded');

-- CreateEnum
CREATE TYPE "SubscriptionTier" AS ENUM ('free', 'pro_monthly', 'pro_annual', 'enterprise');

-- CreateEnum
CREATE TYPE "SubscriptionStatus" AS ENUM ('active', 'past_due', 'cancelled', 'trialing');

-- CreateEnum
CREATE TYPE "NotificationType" AS ENUM ('booking_reminder', 'due_payment', 'subscription_alert', 'system_notice', 'broadcast', 'support_reply');

-- CreateTable
CREATE TABLE "beauticians" (
    "id" UUID NOT NULL,
    "phone" VARCHAR(15) NOT NULL,
    "business_name" VARCHAR(150) NOT NULL,
    "owner_name" VARCHAR(100) NOT NULL,
    "business_types" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "profile_photo_url" TEXT,
    "address" TEXT,
    "city" VARCHAR(50),
    "state" VARCHAR(50),
    "pincode" VARCHAR(10),
    "status" "BeauticianStatus" NOT NULL DEFAULT 'active',
    "active_theme" "ThemeType" NOT NULL DEFAULT 'signature',
    "theme_mode" VARCHAR(10) NOT NULL DEFAULT 'dark',
    "instagram_handle" VARCHAR(50),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "beauticians_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "users" (
    "id" UUID NOT NULL,
    "beautician_id" UUID NOT NULL,
    "phone" VARCHAR(15) NOT NULL,
    "role" "Role" NOT NULL DEFAULT 'owner',
    "last_login_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "otp_verifications" (
    "id" UUID NOT NULL,
    "phone" VARCHAR(15) NOT NULL,
    "otp_hash" VARCHAR(255) NOT NULL,
    "attempts" SMALLINT NOT NULL DEFAULT 0,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "is_verified" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "otp_verifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "clients" (
    "id" UUID NOT NULL,
    "beautician_id" UUID NOT NULL,
    "name" VARCHAR(100) NOT NULL,
    "phone" VARCHAR(15) NOT NULL,
    "email" VARCHAR(100),
    "address" TEXT,
    "notes" TEXT,
    "profile_photo_url" TEXT,
    "is_vip" BOOLEAN NOT NULL DEFAULT false,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "wedding_date" DATE,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "clients_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "service_packages" (
    "id" UUID NOT NULL,
    "beautician_id" UUID NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "service_type" "ServiceType" NOT NULL,
    "description" TEXT,
    "duration_minutes" INTEGER NOT NULL DEFAULT 60,
    "price_paise" BIGINT NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "service_packages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bookings" (
    "id" UUID NOT NULL,
    "beautician_id" UUID NOT NULL,
    "client_id" UUID NOT NULL,
    "status" "BookingStatus" NOT NULL DEFAULT 'enquiry',
    "booking_date" DATE NOT NULL,
    "start_time" TIMESTAMP(3),
    "end_time" TIMESTAMP(3),
    "event_location" TEXT,
    "total_amount_paise" BIGINT NOT NULL DEFAULT 0,
    "advance_paid_paise" BIGINT NOT NULL DEFAULT 0,
    "balance_due_paise" BIGINT NOT NULL DEFAULT 0,
    "notes" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "bookings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "booking_items" (
    "id" UUID NOT NULL,
    "booking_id" UUID NOT NULL,
    "service_package_id" UUID,
    "custom_title" VARCHAR(120) NOT NULL,
    "quantity" SMALLINT NOT NULL DEFAULT 1,
    "unit_price_paise" BIGINT NOT NULL,
    "total_price_paise" BIGINT NOT NULL,

    CONSTRAINT "booking_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payments" (
    "id" UUID NOT NULL,
    "booking_id" UUID NOT NULL,
    "amount_paise" BIGINT NOT NULL,
    "payment_mode" "PaymentMode" NOT NULL,
    "status" "PaymentStatus" NOT NULL DEFAULT 'successful',
    "transaction_ref" VARCHAR(100),
    "razorpay_payment_id" VARCHAR(100),
    "notes" TEXT,
    "received_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "expenses" (
    "id" UUID NOT NULL,
    "beautician_id" UUID NOT NULL,
    "category" "ExpenseCategory" NOT NULL,
    "title" VARCHAR(150) NOT NULL,
    "amount_paise" BIGINT NOT NULL,
    "expense_date" DATE NOT NULL,
    "receipt_url" TEXT,
    "notes" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "expenses_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "subscriptions" (
    "id" UUID NOT NULL,
    "beautician_id" UUID NOT NULL,
    "tier" "SubscriptionTier" NOT NULL DEFAULT 'free',
    "status" "SubscriptionStatus" NOT NULL DEFAULT 'active',
    "current_period_start" TIMESTAMP(3) NOT NULL,
    "current_period_end" TIMESTAMP(3) NOT NULL,
    "razorpay_subscription_id" VARCHAR(100),
    "client_limit" INTEGER NOT NULL DEFAULT 20,
    "gallery_limit" INTEGER NOT NULL DEFAULT 10,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "subscriptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "gallery_photos" (
    "id" UUID NOT NULL,
    "beautician_id" UUID NOT NULL,
    "booking_id" UUID,
    "title" VARCHAR(150) NOT NULL DEFAULT 'Finished Look',
    "place" VARCHAR(120),
    "image_url" TEXT NOT NULL DEFAULT '',
    "thumbnail_url" TEXT,
    "extra_images" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "service_tag" "ServiceType",
    "caption" TEXT,
    "instagram_handle" VARCHAR(100),
    "instagram_url" TEXT,
    "posted_to_instagram" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "gallery_photos_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "reminders" (
    "id" UUID NOT NULL,
    "beautician_id" UUID NOT NULL,
    "booking_id" UUID,
    "title" VARCHAR(150) NOT NULL,
    "remind_at" TIMESTAMP(3) NOT NULL,
    "is_completed" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "reminders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notifications" (
    "id" UUID NOT NULL,
    "beautician_id" UUID NOT NULL,
    "type" "NotificationType" NOT NULL,
    "title" VARCHAR(160) NOT NULL,
    "message" TEXT NOT NULL,
    "image_url" TEXT,
    "meta" JSONB,
    "is_read" BOOLEAN NOT NULL DEFAULT false,
    "action_url" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "device_tokens" (
    "id" UUID NOT NULL,
    "beautician_id" UUID NOT NULL,
    "fcm_token" VARCHAR(255) NOT NULL,
    "device_os" VARCHAR(20) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "device_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_logs" (
    "id" UUID NOT NULL,
    "beautician_id" UUID NOT NULL,
    "user_id" UUID,
    "action" VARCHAR(80) NOT NULL,
    "target_table" VARCHAR(50) NOT NULL,
    "target_id" UUID,
    "ip_address" VARCHAR(45),
    "timestamp" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "account_deletion_logs" (
    "id" UUID NOT NULL,
    "beautician_id" UUID,
    "business_name" VARCHAR(150) NOT NULL,
    "owner_name" VARCHAR(100) NOT NULL,
    "phone" VARCHAR(20) NOT NULL,
    "city" VARCHAR(50),
    "state" VARCHAR(50),
    "plan_tier" VARCHAR(30) NOT NULL DEFAULT 'free',
    "total_orders" INTEGER NOT NULL DEFAULT 0,
    "total_clients" INTEGER NOT NULL DEFAULT 0,
    "deleted_by" VARCHAR(40) NOT NULL DEFAULT 'Self (App Settings)',
    "reason" TEXT,
    "feedback" TEXT,
    "signed_up_at" TIMESTAMP(3),
    "deleted_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "account_deletion_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "app_telemetry_events" (
    "id" UUID NOT NULL,
    "beautician_id" UUID,
    "device_id" VARCHAR(80),
    "platform" VARCHAR(20) NOT NULL,
    "app_version" VARCHAR(30) NOT NULL DEFAULT '1.0.0',
    "screen_name" VARCHAR(80) NOT NULL,
    "action_name" VARCHAR(80) NOT NULL DEFAULT 'screen_view',
    "battery_pct" SMALLINT,
    "is_charging" BOOLEAN,
    "network_type" VARCHAR(30),
    "latency_ms" INTEGER,
    "device_model" VARCHAR(80),
    "os_version" VARCHAR(40),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "app_telemetry_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "app_bug_reports" (
    "id" UUID NOT NULL,
    "beautician_id" UUID,
    "shop_name" VARCHAR(150),
    "owner_phone" VARCHAR(20),
    "platform" VARCHAR(20) NOT NULL,
    "app_version" VARCHAR(30) NOT NULL DEFAULT '1.0.0',
    "screen_name" VARCHAR(80) NOT NULL,
    "severity" VARCHAR(20) NOT NULL DEFAULT 'medium',
    "error_message" TEXT NOT NULL,
    "stack_trace" TEXT,
    "status" VARCHAR(30) NOT NULL DEFAULT 'Open',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "app_bug_reports_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "admin_console_users" (
    "id" UUID NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "email" VARCHAR(150) NOT NULL,
    "password_hash" VARCHAR(255) NOT NULL,
    "role" VARCHAR(30) NOT NULL DEFAULT 'Staff',
    "access_level" VARCHAR(40) NOT NULL DEFAULT 'Full Access',
    "permissions" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "last_login_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "admin_console_users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ad_spend_logs" (
    "date_iso" VARCHAR(10) NOT NULL,
    "amount_spent_inr" INTEGER NOT NULL DEFAULT 0,
    "notes" TEXT,
    "updated_by" VARCHAR(150),
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ad_spend_logs_pkey" PRIMARY KEY ("date_iso")
);

-- CreateTable
CREATE TABLE "merchant_call_logs" (
    "id" UUID NOT NULL,
    "beautician_id" UUID,
    "shop_name" VARCHAR(150) NOT NULL,
    "shop_phone" VARCHAR(20) NOT NULL,
    "employee_email" VARCHAR(150) NOT NULL,
    "employee_name" VARCHAR(120) NOT NULL,
    "call_status" VARCHAR(30) NOT NULL,
    "response_type" VARCHAR(30),
    "how_heard" VARCHAR(120),
    "demo_status" VARCHAR(60),
    "service_doing" VARCHAR(180),
    "feedback" TEXT,
    "notes" TEXT,
    "duration_seconds" INTEGER NOT NULL DEFAULT 0,
    "response_date" VARCHAR(20) NOT NULL,
    "follow_up_date" VARCHAR(20),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "merchant_call_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "subscription_transactions" (
    "id" UUID NOT NULL,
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
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "subscription_transactions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "engagement_assets" (
    "id" UUID NOT NULL,
    "filename" VARCHAR(180) NOT NULL,
    "mime_type" VARCHAR(60) NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "data_base64" TEXT NOT NULL,
    "created_by" VARCHAR(150),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "engagement_assets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "in_app_popups" (
    "id" UUID NOT NULL,
    "title" VARCHAR(160),
    "target_audience" VARCHAR(40) NOT NULL DEFAULT 'all',
    "target_beautician_id" UUID,
    "target_state" VARCHAR(60),
    "target_city" VARCHAR(60),
    "placement" VARCHAR(30) NOT NULL DEFAULT 'full_screen_75',
    "display_type" VARCHAR(30) NOT NULL DEFAULT 'single_image',
    "images" JSONB NOT NULL DEFAULT '[]',
    "dismissible" BOOLEAN NOT NULL DEFAULT true,
    "start_date" TIMESTAMP(3) NOT NULL,
    "end_date" TIMESTAMP(3) NOT NULL,
    "action_label" VARCHAR(80),
    "app_route" VARCHAR(60) NOT NULL DEFAULT 'home',
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_by" VARCHAR(150),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "in_app_popups_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "in_app_popup_dismissals" (
    "id" UUID NOT NULL,
    "popup_id" UUID NOT NULL,
    "beautician_id" UUID NOT NULL,
    "action_taken" VARCHAR(24) NOT NULL DEFAULT 'dismissed',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "in_app_popup_dismissals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "push_broadcasts" (
    "id" UUID NOT NULL,
    "title" VARCHAR(160) NOT NULL,
    "message" TEXT NOT NULL,
    "target_audience" VARCHAR(40) NOT NULL DEFAULT 'all',
    "target_beautician_id" UUID,
    "target_state" VARCHAR(60),
    "target_city" VARCHAR(60),
    "image_url" TEXT,
    "delivery_mode" VARCHAR(24) NOT NULL DEFAULT 'immediate',
    "scheduled_at" TIMESTAMP(3),
    "status" VARCHAR(24) NOT NULL DEFAULT 'scheduled',
    "sent_at" TIMESTAMP(3),
    "recipient_count" INTEGER NOT NULL DEFAULT 0,
    "push_sent_count" INTEGER NOT NULL DEFAULT 0,
    "error_message" TEXT,
    "created_by" VARCHAR(150),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "push_broadcasts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "support_tickets" (
    "id" UUID NOT NULL,
    "beautician_id" UUID NOT NULL,
    "merchant_name" VARCHAR(120) NOT NULL,
    "studio_name" VARCHAR(150) NOT NULL,
    "phone" VARCHAR(20) NOT NULL,
    "city" VARCHAR(60),
    "state" VARCHAR(60),
    "subject" VARCHAR(160) NOT NULL DEFAULT 'Support Request',
    "issue" TEXT NOT NULL,
    "status" VARCHAR(24) NOT NULL DEFAULT 'open',
    "admin_reply" TEXT,
    "replied_by" VARCHAR(150),
    "replied_at" TIMESTAMP(3),
    "reply_popup_acked_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "support_tickets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "qr_pairing_sessions" (
    "id" VARCHAR(64) NOT NULL,
    "socket_id" VARCHAR(120),
    "status" VARCHAR(24) NOT NULL DEFAULT 'pending',
    "auth_payload" TEXT,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "qr_pairing_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "beauticians_phone_key" ON "beauticians"("phone");

-- CreateIndex
CREATE INDEX "beauticians_status_idx" ON "beauticians"("status");

-- CreateIndex
CREATE INDEX "idx_beauticians_city" ON "beauticians"("city");

-- CreateIndex
CREATE INDEX "beauticians_created_at_idx" ON "beauticians"("created_at");

-- CreateIndex
CREATE INDEX "beauticians_status_created_at_idx" ON "beauticians"("status", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "users_phone_key" ON "users"("phone");

-- CreateIndex
CREATE INDEX "users_beautician_id_idx" ON "users"("beautician_id");

-- CreateIndex
CREATE INDEX "otp_verifications_phone_created_at_idx" ON "otp_verifications"("phone", "created_at");

-- CreateIndex
CREATE INDEX "otp_verifications_is_verified_created_at_idx" ON "otp_verifications"("is_verified", "created_at");

-- CreateIndex
CREATE INDEX "otp_verifications_phone_is_verified_created_at_idx" ON "otp_verifications"("phone", "is_verified", "created_at");

-- CreateIndex
CREATE INDEX "clients_beautician_id_idx" ON "clients"("beautician_id");

-- CreateIndex
CREATE INDEX "clients_beautician_id_name_idx" ON "clients"("beautician_id", "name");

-- CreateIndex
CREATE UNIQUE INDEX "clients_beautician_id_phone_key" ON "clients"("beautician_id", "phone");

-- CreateIndex
CREATE INDEX "service_packages_beautician_id_idx" ON "service_packages"("beautician_id");

-- CreateIndex
CREATE INDEX "service_packages_beautician_id_is_active_idx" ON "service_packages"("beautician_id", "is_active");

-- CreateIndex
CREATE INDEX "service_packages_beautician_id_is_active_service_type_idx" ON "service_packages"("beautician_id", "is_active", "service_type");

-- CreateIndex
CREATE INDEX "bookings_beautician_id_booking_date_idx" ON "bookings"("beautician_id", "booking_date");

-- CreateIndex
CREATE INDEX "bookings_beautician_id_created_at_idx" ON "bookings"("beautician_id", "created_at");

-- CreateIndex
CREATE INDEX "bookings_beautician_id_status_idx" ON "bookings"("beautician_id", "status");

-- CreateIndex
CREATE INDEX "bookings_beautician_id_status_booking_date_idx" ON "bookings"("beautician_id", "status", "booking_date");

-- CreateIndex
CREATE INDEX "bookings_client_id_idx" ON "bookings"("client_id");

-- CreateIndex
CREATE INDEX "bookings_created_at_idx" ON "bookings"("created_at");

-- CreateIndex
CREATE INDEX "bookings_status_idx" ON "bookings"("status");

-- CreateIndex
CREATE INDEX "booking_items_booking_id_idx" ON "booking_items"("booking_id");

-- CreateIndex
CREATE INDEX "booking_items_service_package_id_idx" ON "booking_items"("service_package_id");

-- CreateIndex
CREATE INDEX "payments_booking_id_idx" ON "payments"("booking_id");

-- CreateIndex
CREATE INDEX "payments_booking_id_status_received_at_idx" ON "payments"("booking_id", "status", "received_at");

-- CreateIndex
CREATE INDEX "payments_status_payment_mode_idx" ON "payments"("status", "payment_mode");

-- CreateIndex
CREATE INDEX "payments_status_received_at_idx" ON "payments"("status", "received_at");

-- CreateIndex
CREATE INDEX "payments_created_at_idx" ON "payments"("created_at");

-- CreateIndex
CREATE INDEX "expenses_beautician_id_expense_date_idx" ON "expenses"("beautician_id", "expense_date");

-- CreateIndex
CREATE UNIQUE INDEX "subscriptions_beautician_id_key" ON "subscriptions"("beautician_id");

-- CreateIndex
CREATE INDEX "subscriptions_status_tier_idx" ON "subscriptions"("status", "tier");

-- CreateIndex
CREATE INDEX "gallery_photos_beautician_id_idx" ON "gallery_photos"("beautician_id");

-- CreateIndex
CREATE INDEX "gallery_photos_beautician_id_created_at_idx" ON "gallery_photos"("beautician_id", "created_at");

-- CreateIndex
CREATE INDEX "reminders_beautician_id_remind_at_idx" ON "reminders"("beautician_id", "remind_at");

-- CreateIndex
CREATE INDEX "notifications_beautician_id_is_read_idx" ON "notifications"("beautician_id", "is_read");

-- CreateIndex
CREATE INDEX "notifications_beautician_id_created_at_idx" ON "notifications"("beautician_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "device_tokens_fcm_token_key" ON "device_tokens"("fcm_token");

-- CreateIndex
CREATE INDEX "device_tokens_beautician_id_idx" ON "device_tokens"("beautician_id");

-- CreateIndex
CREATE INDEX "audit_logs_beautician_id_timestamp_idx" ON "audit_logs"("beautician_id", "timestamp");

-- CreateIndex
CREATE INDEX "idx_audit_logs_timestamp" ON "audit_logs"("timestamp");

-- CreateIndex
CREATE INDEX "account_deletion_logs_deleted_at_idx" ON "account_deletion_logs"("deleted_at");

-- CreateIndex
CREATE INDEX "app_telemetry_events_created_at_idx" ON "app_telemetry_events"("created_at");

-- CreateIndex
CREATE INDEX "app_telemetry_events_screen_name_created_at_idx" ON "app_telemetry_events"("screen_name", "created_at");

-- CreateIndex
CREATE INDEX "app_telemetry_events_platform_created_at_idx" ON "app_telemetry_events"("platform", "created_at");

-- CreateIndex
CREATE INDEX "app_telemetry_events_device_id_idx" ON "app_telemetry_events"("device_id");

-- CreateIndex
CREATE INDEX "app_telemetry_events_beautician_id_idx" ON "app_telemetry_events"("beautician_id");

-- CreateIndex
CREATE INDEX "app_bug_reports_status_created_at_idx" ON "app_bug_reports"("status", "created_at");

-- CreateIndex
CREATE INDEX "app_bug_reports_created_at_idx" ON "app_bug_reports"("created_at");

-- CreateIndex
CREATE UNIQUE INDEX "admin_console_users_email_key" ON "admin_console_users"("email");

-- CreateIndex
CREATE INDEX "merchant_call_logs_created_at_idx" ON "merchant_call_logs"("created_at");

-- CreateIndex
CREATE INDEX "merchant_call_logs_employee_email_idx" ON "merchant_call_logs"("employee_email");

-- CreateIndex
CREATE INDEX "merchant_call_logs_beautician_id_idx" ON "merchant_call_logs"("beautician_id");

-- CreateIndex
CREATE INDEX "idx_merchant_call_logs_response_date" ON "merchant_call_logs"("response_date");

-- CreateIndex
CREATE UNIQUE INDEX "subscription_transactions_txnid_key" ON "subscription_transactions"("txnid");

-- CreateIndex
CREATE INDEX "subscription_transactions_beautician_id_created_at_idx" ON "subscription_transactions"("beautician_id", "created_at");

-- CreateIndex
CREATE INDEX "subscription_transactions_beautician_id_status_created_at_idx" ON "subscription_transactions"("beautician_id", "status", "created_at");

-- CreateIndex
CREATE INDEX "subscription_transactions_status_created_at_idx" ON "subscription_transactions"("status", "created_at");

-- CreateIndex
CREATE INDEX "engagement_assets_created_at_idx" ON "engagement_assets"("created_at");

-- CreateIndex
CREATE INDEX "in_app_popups_is_active_start_date_end_date_idx" ON "in_app_popups"("is_active", "start_date", "end_date");

-- CreateIndex
CREATE INDEX "in_app_popups_created_at_idx" ON "in_app_popups"("created_at");

-- CreateIndex
CREATE INDEX "in_app_popup_dismissals_beautician_id_idx" ON "in_app_popup_dismissals"("beautician_id");

-- CreateIndex
CREATE UNIQUE INDEX "in_app_popup_dismissals_popup_id_beautician_id_key" ON "in_app_popup_dismissals"("popup_id", "beautician_id");

-- CreateIndex
CREATE INDEX "push_broadcasts_status_scheduled_at_idx" ON "push_broadcasts"("status", "scheduled_at");

-- CreateIndex
CREATE INDEX "push_broadcasts_created_at_idx" ON "push_broadcasts"("created_at");

-- CreateIndex
CREATE INDEX "support_tickets_beautician_id_created_at_idx" ON "support_tickets"("beautician_id", "created_at");

-- CreateIndex
CREATE INDEX "support_tickets_status_created_at_idx" ON "support_tickets"("status", "created_at");

-- CreateIndex
CREATE INDEX "support_tickets_beautician_id_reply_popup_acked_at_idx" ON "support_tickets"("beautician_id", "reply_popup_acked_at");

-- CreateIndex
CREATE INDEX "idx_qr_pairing_sessions_expires_at" ON "qr_pairing_sessions"("expires_at");

-- AddForeignKey
ALTER TABLE "users" ADD CONSTRAINT "users_beautician_id_fkey" FOREIGN KEY ("beautician_id") REFERENCES "beauticians"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "clients" ADD CONSTRAINT "clients_beautician_id_fkey" FOREIGN KEY ("beautician_id") REFERENCES "beauticians"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "service_packages" ADD CONSTRAINT "service_packages_beautician_id_fkey" FOREIGN KEY ("beautician_id") REFERENCES "beauticians"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_beautician_id_fkey" FOREIGN KEY ("beautician_id") REFERENCES "beauticians"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_client_id_fkey" FOREIGN KEY ("client_id") REFERENCES "clients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "booking_items" ADD CONSTRAINT "booking_items_booking_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "booking_items" ADD CONSTRAINT "booking_items_service_package_id_fkey" FOREIGN KEY ("service_package_id") REFERENCES "service_packages"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_booking_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_beautician_id_fkey" FOREIGN KEY ("beautician_id") REFERENCES "beauticians"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_beautician_id_fkey" FOREIGN KEY ("beautician_id") REFERENCES "beauticians"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "gallery_photos" ADD CONSTRAINT "gallery_photos_beautician_id_fkey" FOREIGN KEY ("beautician_id") REFERENCES "beauticians"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "gallery_photos" ADD CONSTRAINT "gallery_photos_booking_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "bookings"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reminders" ADD CONSTRAINT "reminders_beautician_id_fkey" FOREIGN KEY ("beautician_id") REFERENCES "beauticians"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reminders" ADD CONSTRAINT "reminders_booking_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "device_tokens" ADD CONSTRAINT "device_tokens_beautician_id_fkey" FOREIGN KEY ("beautician_id") REFERENCES "beauticians"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_beautician_id_fkey" FOREIGN KEY ("beautician_id") REFERENCES "beauticians"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subscription_transactions" ADD CONSTRAINT "subscription_transactions_beautician_id_fkey" FOREIGN KEY ("beautician_id") REFERENCES "beauticians"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "in_app_popup_dismissals" ADD CONSTRAINT "in_app_popup_dismissals_popup_id_fkey" FOREIGN KEY ("popup_id") REFERENCES "in_app_popups"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "in_app_popup_dismissals" ADD CONSTRAINT "in_app_popup_dismissals_beautician_id_fkey" FOREIGN KEY ("beautician_id") REFERENCES "beauticians"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "support_tickets" ADD CONSTRAINT "support_tickets_beautician_id_fkey" FOREIGN KEY ("beautician_id") REFERENCES "beauticians"("id") ON DELETE CASCADE ON UPDATE CASCADE;


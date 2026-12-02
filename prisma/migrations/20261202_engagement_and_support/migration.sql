-- Add broadcast and support_reply notification types & metadata columns
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'broadcast';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'support_reply';

ALTER TABLE "notifications" ALTER COLUMN "title" TYPE VARCHAR(160);
ALTER TABLE "notifications" ADD COLUMN IF NOT EXISTS "image_url" TEXT;
ALTER TABLE "notifications" ADD COLUMN IF NOT EXISTS "meta" JSONB;
CREATE INDEX IF NOT EXISTS "notifications_beautician_id_created_at_idx" ON "notifications"("beautician_id", "created_at");

-- Engagement uploaded image assets
CREATE TABLE IF NOT EXISTS "engagement_assets" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "filename" VARCHAR(180) NOT NULL,
  "mime_type" VARCHAR(60) NOT NULL,
  "size_bytes" INTEGER NOT NULL,
  "data_base64" TEXT NOT NULL,
  "created_by" VARCHAR(150),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "engagement_assets_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "engagement_assets_created_at_idx" ON "engagement_assets"("created_at");

-- In-App Pop-Ups & Announcements
CREATE TABLE IF NOT EXISTS "in_app_popups" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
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
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "in_app_popups_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "in_app_popups_is_active_start_date_end_date_idx" ON "in_app_popups"("is_active", "start_date", "end_date");
CREATE INDEX IF NOT EXISTS "in_app_popups_created_at_idx" ON "in_app_popups"("created_at");

-- Per-merchant popup dismissals / click tracking
CREATE TABLE IF NOT EXISTS "in_app_popup_dismissals" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "popup_id" UUID NOT NULL,
  "beautician_id" UUID NOT NULL,
  "action_taken" VARCHAR(24) NOT NULL DEFAULT 'dismissed',
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "in_app_popup_dismissals_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "in_app_popup_dismissals_popup_id_fkey" FOREIGN KEY ("popup_id") REFERENCES "in_app_popups"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "in_app_popup_dismissals_beautician_id_fkey" FOREIGN KEY ("beautician_id") REFERENCES "beauticians"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "in_app_popup_dismissals_popup_id_beautician_id_key" ON "in_app_popup_dismissals"("popup_id", "beautician_id");
CREATE INDEX IF NOT EXISTS "in_app_popup_dismissals_beautician_id_idx" ON "in_app_popup_dismissals"("beautician_id");

-- Push Broadcast Campaigns (Immediate & Scheduled)
CREATE TABLE IF NOT EXISTS "push_broadcasts" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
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
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "push_broadcasts_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "push_broadcasts_status_scheduled_at_idx" ON "push_broadcasts"("status", "scheduled_at");
CREATE INDEX IF NOT EXISTS "push_broadcasts_created_at_idx" ON "push_broadcasts"("created_at");

-- Support Desk Tickets
CREATE TABLE IF NOT EXISTS "support_tickets" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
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
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "support_tickets_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "support_tickets_beautician_id_fkey" FOREIGN KEY ("beautician_id") REFERENCES "beauticians"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "support_tickets_beautician_id_created_at_idx" ON "support_tickets"("beautician_id", "created_at");
CREATE INDEX IF NOT EXISTS "support_tickets_status_created_at_idx" ON "support_tickets"("status", "created_at");
CREATE INDEX IF NOT EXISTS "support_tickets_beautician_id_reply_popup_acked_at_idx" ON "support_tickets"("beautician_id", "reply_popup_acked_at");

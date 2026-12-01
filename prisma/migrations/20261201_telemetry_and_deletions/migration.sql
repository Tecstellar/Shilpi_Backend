-- Shilpi Real Telemetry, App Bugs & Account Deletion Audit Tables (Non-destructive)
CREATE TABLE IF NOT EXISTS "account_deletion_logs" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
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

CREATE INDEX IF NOT EXISTS "account_deletion_logs_deleted_at_idx" ON "account_deletion_logs"("deleted_at");

CREATE TABLE IF NOT EXISTS "app_telemetry_events" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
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

CREATE INDEX IF NOT EXISTS "app_telemetry_events_created_at_idx" ON "app_telemetry_events"("created_at");
CREATE INDEX IF NOT EXISTS "app_telemetry_events_screen_name_created_at_idx" ON "app_telemetry_events"("screen_name", "created_at");
CREATE INDEX IF NOT EXISTS "app_telemetry_events_beautician_id_idx" ON "app_telemetry_events"("beautician_id");

CREATE TABLE IF NOT EXISTS "app_bug_reports" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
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

CREATE INDEX IF NOT EXISTS "app_bug_reports_status_created_at_idx" ON "app_bug_reports"("status", "created_at");
CREATE INDEX IF NOT EXISTS "app_bug_reports_created_at_idx" ON "app_bug_reports"("created_at");

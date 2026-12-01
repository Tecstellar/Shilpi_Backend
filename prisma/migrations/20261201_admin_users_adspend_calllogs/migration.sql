-- Non-destructive additive tables for Super Admin / Console Users, Daily Ad Spend, and Call Tracking Logs
CREATE TABLE IF NOT EXISTS "admin_console_users" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "name" VARCHAR(120) NOT NULL,
  "email" VARCHAR(150) NOT NULL UNIQUE,
  "password_hash" VARCHAR(255) NOT NULL,
  "role" VARCHAR(30) NOT NULL DEFAULT 'Staff',
  "access_level" VARCHAR(40) NOT NULL DEFAULT 'Full Access',
  "permissions" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "is_active" BOOLEAN NOT NULL DEFAULT true,
  "last_login_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "admin_console_users_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "ad_spend_logs" (
  "date_iso" VARCHAR(10) NOT NULL,
  "amount_spent_inr" INTEGER NOT NULL DEFAULT 0,
  "notes" TEXT,
  "updated_by" VARCHAR(150),
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ad_spend_logs_pkey" PRIMARY KEY ("date_iso")
);

CREATE TABLE IF NOT EXISTS "merchant_call_logs" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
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

CREATE INDEX IF NOT EXISTS "merchant_call_logs_created_at_idx" ON "merchant_call_logs"("created_at");
CREATE INDEX IF NOT EXISTS "merchant_call_logs_employee_email_idx" ON "merchant_call_logs"("employee_email");
CREATE INDEX IF NOT EXISTS "merchant_call_logs_beautician_id_idx" ON "merchant_call_logs"("beautician_id");

-- Ensure dependent tables exist idempotently before creating composite speed indexes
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
);

-- High-speed composite indexes for multi-platform (Android / iOS / Web / Admin) hot paths
CREATE INDEX IF NOT EXISTS "service_packages_beautician_id_is_active_service_type_idx"
  ON "service_packages"("beautician_id", "is_active", "service_type");

CREATE INDEX IF NOT EXISTS "bookings_beautician_id_created_at_idx"
  ON "bookings"("beautician_id", "created_at");

CREATE INDEX IF NOT EXISTS "payments_booking_id_status_received_at_idx"
  ON "payments"("booking_id", "status", "received_at");

CREATE INDEX IF NOT EXISTS "gallery_photos_beautician_id_created_at_idx"
  ON "gallery_photos"("beautician_id", "created_at");

CREATE INDEX IF NOT EXISTS "app_telemetry_events_platform_created_at_idx"
  ON "app_telemetry_events"("platform", "created_at");

CREATE INDEX IF NOT EXISTS "app_telemetry_events_device_id_idx"
  ON "app_telemetry_events"("device_id");

CREATE INDEX IF NOT EXISTS "subscription_transactions_beautician_id_status_created_at_idx"
  ON "subscription_transactions"("beautician_id", "status", "created_at");

CREATE INDEX IF NOT EXISTS "idx_beauticians_city"
  ON "beauticians"("city");

CREATE INDEX IF NOT EXISTS "idx_audit_logs_timestamp"
  ON "audit_logs"("timestamp");

CREATE INDEX IF NOT EXISTS "idx_merchant_call_logs_response_date"
  ON "merchant_call_logs"("response_date");

CREATE TABLE IF NOT EXISTS "qr_pairing_sessions" (
  "id" VARCHAR(64) NOT NULL,
  "socket_id" VARCHAR(120),
  "status" VARCHAR(24) NOT NULL DEFAULT 'pending',
  "auth_payload" TEXT,
  "expires_at" TIMESTAMP(3) NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "qr_pairing_sessions_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "idx_qr_pairing_sessions_expires_at"
  ON "qr_pairing_sessions"("expires_at");

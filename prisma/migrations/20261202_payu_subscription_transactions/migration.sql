-- PayU Subscription Transactions Ledger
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

CREATE UNIQUE INDEX IF NOT EXISTS "subscription_transactions_txnid_key"
  ON "subscription_transactions"("txnid");
CREATE INDEX IF NOT EXISTS "subscription_transactions_beautician_id_created_at_idx"
  ON "subscription_transactions"("beautician_id", "created_at");
CREATE INDEX IF NOT EXISTS "subscription_transactions_status_created_at_idx"
  ON "subscription_transactions"("status", "created_at");

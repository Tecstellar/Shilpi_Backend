-- AlterTable: Add beautician experience & coordinates
ALTER TABLE "beauticians"
ADD COLUMN IF NOT EXISTS "experience_years" INTEGER,
ADD COLUMN IF NOT EXISTS "latitude" DOUBLE PRECISION,
ADD COLUMN IF NOT EXISTS "longitude" DOUBLE PRECISION;

-- CreateTable: Customer discovery accounts
CREATE TABLE IF NOT EXISTS "customer_accounts" (
    "id" UUID NOT NULL,
    "phone" VARCHAR(15) NOT NULL,
    "full_name" VARCHAR(120) NOT NULL,
    "address" TEXT,
    "city" VARCHAR(80),
    "pincode" VARCHAR(10),
    "latitude" DOUBLE PRECISION,
    "longitude" DOUBLE PRECISION,
    "last_login_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "customer_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "customer_accounts_phone_key" ON "customer_accounts"("phone");
CREATE INDEX IF NOT EXISTS "customer_accounts_city_idx" ON "customer_accounts"("city");
CREATE INDEX IF NOT EXISTS "customer_accounts_pincode_idx" ON "customer_accounts"("pincode");

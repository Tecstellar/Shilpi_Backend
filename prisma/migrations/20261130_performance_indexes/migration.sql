-- Shilpi Performance & Scaling Indexes (Non-destructive)
DROP INDEX IF EXISTS "beauticians_phone_idx";

CREATE INDEX IF NOT EXISTS "beauticians_created_at_idx" ON "beauticians"("created_at");
CREATE INDEX IF NOT EXISTS "beauticians_status_created_at_idx" ON "beauticians"("status", "created_at");

CREATE INDEX IF NOT EXISTS "otp_verifications_is_verified_created_at_idx" ON "otp_verifications"("is_verified", "created_at");
CREATE INDEX IF NOT EXISTS "otp_verifications_phone_is_verified_created_at_idx" ON "otp_verifications"("phone", "is_verified", "created_at");

CREATE INDEX IF NOT EXISTS "service_packages_beautician_id_is_active_idx" ON "service_packages"("beautician_id", "is_active");

CREATE INDEX IF NOT EXISTS "bookings_beautician_id_status_booking_date_idx" ON "bookings"("beautician_id", "status", "booking_date");
CREATE INDEX IF NOT EXISTS "bookings_created_at_idx" ON "bookings"("created_at");
CREATE INDEX IF NOT EXISTS "bookings_status_idx" ON "bookings"("status");

CREATE INDEX IF NOT EXISTS "booking_items_service_package_id_idx" ON "booking_items"("service_package_id");

CREATE INDEX IF NOT EXISTS "payments_status_payment_mode_idx" ON "payments"("status", "payment_mode");
CREATE INDEX IF NOT EXISTS "payments_status_received_at_idx" ON "payments"("status", "received_at");
CREATE INDEX IF NOT EXISTS "payments_created_at_idx" ON "payments"("created_at");

CREATE INDEX IF NOT EXISTS "subscriptions_status_tier_idx" ON "subscriptions"("status", "tier");

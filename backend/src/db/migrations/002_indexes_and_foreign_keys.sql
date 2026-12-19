-- Migration 002: Add missing foreign-key constraints and composite indexes

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_batches_brand') THEN
    ALTER TABLE batches
      ADD CONSTRAINT fk_batches_brand
      FOREIGN KEY (brand) REFERENCES brands(address) ON DELETE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_batch_units_batch') THEN
    ALTER TABLE batch_units
      ADD CONSTRAINT fk_batch_units_batch
      FOREIGN KEY (brand, batch_id) REFERENCES batches(brand, batch_id) ON DELETE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_units_batch') THEN
    ALTER TABLE units
      ADD CONSTRAINT fk_units_batch
      FOREIGN KEY (brand, batch_id) REFERENCES batches(brand, batch_id) ON DELETE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_claims_unit') THEN
    ALTER TABLE claims
      ADD CONSTRAINT fk_claims_unit
      FOREIGN KEY (unit_id) REFERENCES units(unit_id) ON DELETE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_batches_brand_created_at ON batches(brand, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_batch_units_brand_batch_created_at ON batch_units(brand, batch_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_claims_service_center_filed_at ON claims(service_center, filed_at DESC);
CREATE INDEX IF NOT EXISTS idx_units_status_warranty_expiry ON units(status, warranty_expiry);
CREATE INDEX IF NOT EXISTS idx_auth_challenges_expires_at ON auth_challenges(expires_at);

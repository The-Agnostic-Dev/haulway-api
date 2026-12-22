ALTER TABLE merchants ADD COLUMN currency text NOT NULL DEFAULT 'NGN';
ALTER TABLE merchants ADD COLUMN billing_mode text NOT NULL DEFAULT 'prepaid';
ALTER TABLE merchants ADD COLUMN credit_limit_minor bigint NOT NULL DEFAULT 0;
ALTER TABLE merchants ADD COLUMN vat_number text;
ALTER TABLE merchants ADD COLUMN locale text NOT NULL DEFAULT 'en';
ALTER TABLE merchants ADD COLUMN settings jsonb NOT NULL DEFAULT '{}';
ALTER TABLE merchants ADD COLUMN approved_at timestamptz;
UPDATE merchants SET credit_limit_minor = round(credit_limit * 100);

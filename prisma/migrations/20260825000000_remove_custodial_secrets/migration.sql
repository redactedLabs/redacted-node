-- Proof credentials are derived and used only in the user's browser.
-- The backend must not retain material capable of authorizing a spend.
ALTER TABLE "accounts"
DROP COLUMN IF EXISTS "secret",
DROP COLUMN IF EXISTS "encryption_key",
DROP COLUMN IF EXISTS "secret_encrypted";

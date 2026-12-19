-- The credential a join code proved a machine has, which the credential it was swapped for may take the place of
-- as it connects (ADR 0031). Kept with the credential, so a restart or newer codes don't lose it.
ALTER TABLE devices ADD COLUMN replaces TEXT;

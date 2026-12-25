-- One that was switched off goes back on in Settings → Automations alone, where its projects are picked: what was kept to
-- guess where it had been on, and when each switch went off, goes.
DELETE FROM settings WHERE key = 'sailLastPlaces';
ALTER TABLE sail_settings DROP COLUMN last_on_at;

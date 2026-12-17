-- What each connected machine last said of its agent CLIs, the models they list and their plan limits
-- (docs/features/plan-limits.md): one row per machine and part, so Settings and Stats show a machine that is offline as
-- it last was, and when. Each board keeps its own: a machine answers each board from that board's store, with its
-- providers. Not in backups: it is what the machine said, which the next read says again.
CREATE TABLE machine_reports (
  machine_id TEXT NOT NULL REFERENCES fleet (id) ON DELETE CASCADE,
  -- providers, models, limits or userMcp (ProviderReportPart).
  part TEXT NOT NULL,
  -- The part as read: {ok, value | error, readAt}.
  report_json TEXT NOT NULL,
  read_at TEXT NOT NULL,
  PRIMARY KEY (machine_id, part)
);

-- Where each provider's CLI is on the machine, as set from this board ({provider: path}); null while none was set, and
-- the machine then keeps the paths it has.
ALTER TABLE fleet ADD COLUMN cli_paths_json TEXT;

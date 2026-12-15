-- How much of each day a machine was online while the board watched (ADR 0039): a cloud board's pick on Any machine puts
-- machines that are always on before ones that are often offline. By the board's own day (UTC), and only the time the
-- board itself ran, so a board that was down counts against no machine. Not in backups: it is about this server.
CREATE TABLE machine_uptime (
  machine_id TEXT NOT NULL REFERENCES fleet (id) ON DELETE CASCADE,
  -- YYYY-MM-DD, UTC.
  day TEXT NOT NULL,
  online_ms INTEGER NOT NULL DEFAULT 0,
  watched_ms INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (machine_id, day)
);

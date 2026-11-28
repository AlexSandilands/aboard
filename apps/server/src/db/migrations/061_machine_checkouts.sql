-- The folder the user chose for each of the board's projects on this runner (ADR 0019). Null until they choose one:
-- a runner's own clone from before (`<data dir>/repos/*`) is the project's root but not a choice, so it reads as not
-- set up and a new hand-over is refused until the user picks a folder.
ALTER TABLE copied_projects ADD COLUMN checkout TEXT;

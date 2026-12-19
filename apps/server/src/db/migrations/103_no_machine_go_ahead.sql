-- A board picks a machine as it sends the start (ADR 0039), so no machine asks whether it may begin, and none loses a
-- task before it was told it may: nothing writes or reads the go-ahead or the machines that lost it before one.
ALTER TABLE machine_picks DROP COLUMN go_ahead_at;
ALTER TABLE machine_picks DROP COLUMN dropped_json;

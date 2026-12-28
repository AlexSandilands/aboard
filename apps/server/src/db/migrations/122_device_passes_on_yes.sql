-- Whether agents on a machine may pass on the owner's yes to a task (ADR 0056), on its credential as its trust is, so
-- joining again starts with it off. Only the copy of the server's devices in the first board uses it here.
ALTER TABLE devices ADD COLUMN passes_on_yes INTEGER NOT NULL DEFAULT 0;

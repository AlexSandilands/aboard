-- The start lease (ADR 0048): a grant that came with its project from another board (a project move). The machine
-- asked it of that board's store there, so only that store's give-up or stop could end it early; one this board hears
-- of is for this board's store. Such a grant holds until it runs out.
ALTER TABLE start_grants ADD COLUMN carried INTEGER NOT NULL DEFAULT 0;

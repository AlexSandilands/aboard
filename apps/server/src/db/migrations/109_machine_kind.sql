-- Whether a machine is a laptop, a desktop or a server, as it last reported it: kept, so one that is offline as the server
-- starts still shows as what it is.
ALTER TABLE fleet ADD COLUMN kind TEXT;

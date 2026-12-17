-- Machines connect to their board by themselves (ADR 0027), so no board pairs with a runner any more: a runner's
-- pairing codes and the tokens it gave boards go. A machine's SSH and direct routes are left out as it is read.
DROP TABLE IF EXISTS fleet_tokens;
DROP TABLE IF EXISTS fleet_pairing_codes;

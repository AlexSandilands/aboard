-- What the user signed off of what PR reviewers asked a person to settle (contracts reviews/signOff.ts): a SignOff[] as
-- JSON, NULL for nothing.
ALTER TABLE tasks ADD COLUMN sign_offs_json TEXT;

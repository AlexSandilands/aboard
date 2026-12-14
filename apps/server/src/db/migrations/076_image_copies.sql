-- Which pasted images a cloud server has copied to its bucket (docs/features/attachments.md#in-a-cloud-servers-bucket).
-- Not part of a backup: it is about this server's bucket. `id` is the image's and points at nothing, since a copy outlives
-- the image it is of: `deleted_at` is when the image was found gone, and the copy goes some days after it.
CREATE TABLE image_copies (
  id TEXT PRIMARY KEY,
  extension TEXT NOT NULL,
  copied_at TEXT NOT NULL,
  deleted_at TEXT
);

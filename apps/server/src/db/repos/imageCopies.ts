import type { TaskAttachment } from "@repo/contracts";
import { toAttachment, type AttachmentRow } from "./attachments.ts";
import type { Sql } from "./sql.ts";

export interface ImageCopy {
  id: string;
  /** The image's file name is `<id>.<extension>`, in the bucket as on disk. */
  extension: string;
  copiedAt: string;
}

const GONE = "id NOT IN (SELECT id FROM task_attachments)";

/** Typed access to image_copies: the images in a cloud server's bucket. */
export function createImageCopiesRepo(sql: Sql) {
  return {
    /** The images on the board that aren't in the bucket, oldest first. */
    waiting(): TaskAttachment[] {
      return sql
        .all<AttachmentRow>(
          "SELECT * FROM task_attachments WHERE id NOT IN (SELECT id FROM image_copies) ORDER BY created_at, rowid",
        )
        .map(toAttachment);
    },
    ids(): string[] {
      return sql.all<{ id: string }>("SELECT id FROM image_copies").map((r) => r.id);
    },
    add({ id, extension, copiedAt }: ImageCopy): void {
      sql.run(
        "INSERT INTO image_copies (id, extension, copied_at) VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING",
        id,
        extension,
        copiedAt,
      );
    },
    remove(id: string): void {
      sql.run("DELETE FROM image_copies WHERE id = ?", id);
    },
    /** Whether an image was deleted, or came back, since `markDeleted` last ran. */
    deletionsChanged(): boolean {
      return sql.get(`SELECT 1 FROM image_copies WHERE (deleted_at IS NULL) = (${GONE}) LIMIT 1`) !== undefined;
    },
    /** Dates the copies of images that are gone, and takes the date off those that are back. */
    markDeleted(at: string): void {
      sql.run(`UPDATE image_copies SET deleted_at = ? WHERE deleted_at IS NULL AND ${GONE}`, at);
      sql.run(`UPDATE image_copies SET deleted_at = NULL WHERE deleted_at IS NOT NULL AND NOT (${GONE})`);
    },
    /** The copies of images deleted before `before`. */
    deletedBefore(before: string): Array<Pick<ImageCopy, "id" | "extension">> {
      return sql.all("SELECT id, extension FROM image_copies WHERE deleted_at < ? ORDER BY deleted_at", before);
    },
    /** How many of the board's images are in the bucket, and when the last one got there. */
    summary(): { copied: number; lastCopiedAt: string | null } {
      return sql.get<{ copied: number; lastCopiedAt: string | null }>(
        "SELECT count(*) AS copied, max(copied_at) AS lastCopiedAt FROM image_copies WHERE deleted_at IS NULL",
      )!;
    },
  };
}

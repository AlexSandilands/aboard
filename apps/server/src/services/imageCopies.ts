import { attachmentExtension, isAttachmentPathId, type TaskAttachment } from "@repo/contracts";
import type { Core } from "./core.ts";

// What a cloud server's bucket holds of the pasted images (docs/features/attachments.md#in-a-cloud-servers-bucket). The
// copying itself is integrations/bucket/images.ts.

/**
 * How long a deleted image stays in the bucket: as far back as the database there can be taken
 * (`snapshot.retention` in apps/cortex/src/hosting.ts), so a board from before the deletion finds it.
 */
export const DELETED_IMAGE_MS = 7 * 24 * 60 * 60 * 1000;

export interface ImageCopiesService {
  /** The images on the board that aren't in the bucket yet. */
  waiting(): TaskAttachment[];
  /** Records that the bucket has the image. */
  copied(image: TaskAttachment): void;
  /**
   * Brings the record in line with the files the bucket really has (`<id>.<extension>` to when each got there). The
   * record can be older than the bucket, when the board was taken back to an earlier time, or about another one.
   */
  found(files: ReadonlyMap<string, string>): void;
  /** Notes which images were deleted, and returns the files in the bucket whose time is up. */
  expired(): Array<{ id: string; file: string }>;
  /** Forgets an image whose file was deleted from the bucket. */
  forget(id: string): void;
  summary(): { copied: number; lastCopiedAt: string | null };
}

/** An image's file name in the bucket. Its task isn't in it: an image pasted into a new task gets one later. */
export function imageFile(image: Pick<TaskAttachment, "id" | "mime">): string | null {
  const extension = attachmentExtension(image.mime);
  // A row a restored backup brought is untrusted, and this becomes a path.
  return extension && isAttachmentPathId(image.id) ? `${image.id}.${extension}` : null;
}

export function createImageCopiesService(core: Pick<Core, "repos" | "now" | "write">): ImageCopiesService {
  const repo = core.repos.imageCopies;
  return {
    waiting: () => repo.waiting().filter((image) => imageFile(image) !== null),

    copied(image) {
      const extension = attachmentExtension(image.mime);
      if (extension) core.write(() => repo.add({ id: image.id, extension, copiedAt: core.now().toISOString() }));
    },

    found(files) {
      const there = new Map(
        [...files].flatMap(([file, copiedAt]) => {
          const [id = "", extension = "", ...rest] = file.split(".");
          return isAttachmentPathId(id) && extension && rest.length === 0 ? [[id, { extension, copiedAt }]] : [];
        }),
      );
      const known = new Set(repo.ids());
      const gone = [...known].filter((id) => !there.has(id));
      const unknown = [...there].filter(([id]) => !known.has(id));
      if (gone.length === 0 && unknown.length === 0) return;
      core.write(() => {
        for (const id of gone) repo.remove(id);
        for (const [id, file] of unknown) repo.add({ id, ...file });
      });
    },

    expired() {
      const now = core.now();
      if (repo.deletionsChanged()) core.write(() => repo.markDeleted(now.toISOString()));
      return repo
        .deletedBefore(new Date(now.getTime() - DELETED_IMAGE_MS).toISOString())
        .map(({ id, extension }) => ({ id, file: `${id}.${extension}` }));
    },

    forget: (id) => core.write(() => repo.remove(id)),
    summary: () => repo.summary(),
  };
}

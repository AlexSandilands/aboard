import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import {
  ATTACHMENT_EXTENSIONS,
  attachmentExtension,
  attachmentIdsIn,
  isAttachmentPathId,
  MAX_ATTACHMENT_BYTES,
  type TaskAttachment,
} from "@repo/contracts";
import { nowIso } from "../db/database.ts";
import { AppError, needsRunner, notFound } from "../errors.ts";
import type { Core } from "./core.ts";

/** Where an image uploaded for a task that doesn't exist yet waits. */
const PENDING_DIR = "_pending";
/** Images of another server's tasks this machine fetched for its agents (`keepFetched`), not of its own. */
const FETCHED_DIR = "_fetched";
/** How long an image no task claimed is kept, and the files of a task this runner gave back. */
const PENDING_TTL_MS = 24 * 60 * 60 * 1000;
/** The cleanup also runs on an upload when this long has passed since the last one. */
const SWEEP_EVERY_MS = 60 * 60 * 1000;

export interface UploadInput {
  /** The task it belongs to; null for the new-task box, whose task is created later (see `claim`). */
  taskId: string | null;
  filename: string;
  mime: string;
  bytes: Uint8Array;
}

export interface AttachmentsService {
  /** Stores an image. Refuses other types, anything over the size cap, and bytes that aren't the type they claim. */
  upload(input: UploadInput): TaskAttachment;
  get(id: string): TaskAttachment;
  /** The image's bytes. */
  read(id: string): { attachment: TaskAttachment; bytes: Buffer };
  /**
   * Stores image files from disk (an agent's screenshots) for the task, like pasted ones. The type comes from the
   * leading bytes. Every file is checked before any is stored, so one bad path attaches nothing.
   */
  uploadFromPaths(taskId: string, paths: readonly string[]): TaskAttachment[];
  /**
   * Stores images read elsewhere (a machine's agent's screenshots, sent with its call: ADR 0042) for the task, all or
   * none, as `uploadFromPaths` does.
   */
  uploadFiles(taskId: string, files: ReadonlyArray<Omit<UploadInput, "taskId">>): TaskAttachment[];
  /**
   * On a runner: keeps one of a held task's images under the board's id for it, so the paths the board's prompts name
   * resolve here. Sent again, it changes nothing.
   */
  /**
   * Keeps an image the board sent, under its id. With no task, unclaimed: one pasted into a launch for a task of a
   * Cortex, which keeps no copy here (ADR 0042), for the launch to read.
   */
  adopt(input: UploadInput & { id: string; taskId: string | null }): TaskAttachment;
  /** The images whose files aren't on this server's disk: a board brought back from its bucket starts with none. */
  withoutFiles(): TaskAttachment[];
  /** Whether the image is on the board and its file isn't on disk. */
  lacksFile(id: string): boolean;
  /** Puts back the file of an image that has none. Refuses bytes that aren't that image's. */
  putFile(id: string, bytes: Uint8Array): void;
  /** Deletes images and their files, for undoing an upload whose follow-up failed. */
  discard(ids: readonly string[]): void;
  /**
   * Keeps an image of another server's task (Cortex's, for an agent on this machine: ADR 0042) beside this server's own,
   * and gives its path. Kept by id, so fetching it again replaces it. Refuses an id or type that can't name a file.
   */
  keepFetched(id: string, mime: string, bytes: Uint8Array): string;
  /** The task's images with their absolute paths on disk, for agents that can open files. */
  forTask(taskId: string): Array<TaskAttachment & { path: string }>;
  /** Gives the unclaimed images that `text` refers to to the task. */
  claim(taskId: string, text: string | null | undefined): void;
  /**
   * The images pasted into a launch dialog, in order, with their files' paths. Refuses an id that isn't an image on
   * disk, or one that belongs to a task other than `taskId` (with no task, any claimed one).
   */
  forLaunch(ids: readonly string[], taskId: string | null): Array<TaskAttachment & { path: string }>;
  /** Gives these unclaimed images to the task, and returns them where they now are. */
  claimIds(taskId: string, ids: readonly string[]): Array<TaskAttachment & { path: string }>;
  /**
   * On a runner: one of the task's images, for the board to copy back. A task given back has no rows here any more, so
   * its files are looked for on disk for as long as they are kept (`keepFilesOf`). NOT_FOUND when there is none.
   */
  readForBoard(id: string, taskId: string): { filename: string; mime: string; bytes: Buffer };
  /**
   * On a runner, after a task's copy is dropped: keeps its files a day from now, so the board can still copy back an
   * image attached just before the task went back.
   */
  keepFilesOf(taskId: string): void;
  /** Deletes a deleted task's files. Call after the delete committed. */
  removeFilesOf(taskId: string): void;
  /** Removes unclaimed images older than a day, and files of tasks that no longer exist untouched for a day. */
  sweep(): void;
}

/** True when the leading bytes are those of the image type `mime` claims, so a file can't pass as something else. */
export function matchesMime(mime: string, b: Uint8Array): boolean {
  const at = (offset: number, text: string) => Array.from(text).every((ch, i) => b[offset + i] === ch.charCodeAt(0));
  switch (mime) {
    case "image/png":
      return b[0] === 0x89 && at(1, "PNG");
    case "image/jpeg":
      return b[0] === 0xff && b[1] === 0xd8;
    case "image/gif":
      return at(0, "GIF8");
    case "image/webp":
      return at(0, "RIFF") && at(8, "WEBP");
    default:
      return false;
  }
}

/** The image type the leading bytes belong to, or undefined when they are none of the accepted ones. */
export function sniffMime(b: Uint8Array): string | undefined {
  return Object.keys(ATTACHMENT_EXTENSIONS).find((mime) => matchesMime(mime, b));
}

/** Reads an image file for upload; refuses a path that isn't a readable image of an accepted type within the size cap. */
export function readImageFile(path: string): Omit<UploadInput, "taskId"> {
  if (!isAbsolute(path)) throw new AppError("VALIDATION", `Image paths must be absolute: ${path}`);
  let size: number;
  try {
    const stat = statSync(path);
    if (!stat.isFile()) throw new AppError("VALIDATION", `Not a file: ${path}`);
    size = stat.size;
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError("VALIDATION", `Can't read ${path}: no such file on the board's machine`);
  }
  if (size > MAX_ATTACHMENT_BYTES) {
    throw new AppError(
      "VALIDATION",
      `${path} is over ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB. Save it as JPEG or WebP, or shrink it, and try again.`,
    );
  }
  const bytes = new Uint8Array(readFileSync(path));
  const mime = sniffMime(bytes);
  if (!mime) throw new AppError("VALIDATION", `${path} is not a PNG, JPEG, GIF or WebP image`);
  return { filename: basename(path), mime, bytes };
}

export function createAttachmentsService(
  core: Core,
  dir: string,
  deps: {
    /** False in the cloud: an agent's files are on another computer, and the paths would name this host's. */
    agentPaths?: boolean;
  } = {},
): AttachmentsService {
  const { repos } = core;
  /**
   * Where the image's file is; null when the row doesn't describe one. Rows a restored backup brought are
   * untrusted: ids and type become path segments, so anything but a UUID and a known type is refused.
   */
  const pathOf = (a: TaskAttachment): string | null => {
    const ext = attachmentExtension(a.mime);
    if (!ext || !isAttachmentPathId(a.id) || (a.taskId !== null && !isAttachmentPathId(a.taskId))) return null;
    return join(dir, a.taskId ?? PENDING_DIR, `${a.id}.${ext}`);
  };
  let lastSweep = 0;

  const get = (id: string): TaskAttachment => {
    const attachment = repos.attachments.get(id);
    if (!attachment) throw notFound("Attachment", id);
    return attachment;
  };

  const lacksFile = (attachment: TaskAttachment): boolean => {
    const path = pathOf(attachment);
    return path !== null && !existsSync(path);
  };

  /** Moves an unclaimed image's file and row to the task; one already claimed (or gone) is left alone. */
  const moveToTask = (id: string, taskId: string) => {
    const attachment = repos.attachments.get(id);
    if (!attachment || attachment.taskId !== null) return;
    const from = pathOf(attachment);
    const to = pathOf({ ...attachment, taskId });
    if (from && to) {
      mkdirSync(join(to, ".."), { recursive: true });
      if (existsSync(from)) renameSync(from, to);
    }
    repos.attachments.setTask(id, taskId);
  };

  return {
    upload({ taskId, filename, mime, bytes }) {
      // Images nobody claimed, and folders of tasks that are gone, are cleaned up now and then, not only at startup.
      if (Date.now() - lastSweep > SWEEP_EVERY_MS) this.sweep();
      if (!attachmentExtension(mime)) {
        throw new AppError("VALIDATION", `Only PNG, JPEG, GIF and WebP images can be attached, not ${mime || "this"}`);
      }
      if (bytes.length === 0) throw new AppError("VALIDATION", "The image is empty");
      if (bytes.length > MAX_ATTACHMENT_BYTES) {
        throw new AppError("VALIDATION", `The image is over ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB`);
      }
      if (!matchesMime(mime, bytes)) throw new AppError("VALIDATION", `The file is not a valid ${mime} image`);
      return core.write((fx) => {
        if (taskId && !repos.tasks.get(taskId)) throw notFound("Task", taskId);
        const attachment: TaskAttachment = {
          id: randomUUID(),
          taskId,
          filename: filename.replace(/[\\/\r\n]/g, "_").slice(0, 200) || "image",
          mime,
          size: bytes.length,
          createdAt: nowIso(),
        };
        const path = pathOf(attachment)!;
        mkdirSync(join(path, ".."), { recursive: true });
        writeFileSync(path, bytes);
        try {
          repos.attachments.insert(attachment);
        } catch (error) {
          rmSync(path, { force: true });
          throw error;
        }
        if (taskId) fx.detail(taskId);
        return attachment;
      });
    },

    adopt({ id, taskId, filename, mime, bytes }) {
      const known = repos.attachments.get(id);
      if (known) return known;
      if (!attachmentExtension(mime) || !matchesMime(mime, bytes) || bytes.length > MAX_ATTACHMENT_BYTES) {
        throw new AppError("VALIDATION", "Not an image the board could have stored");
      }
      return core.write((fx) => {
        if (taskId !== null && !repos.tasks.get(taskId)) throw notFound("Task", taskId);
        const attachment: TaskAttachment = {
          id,
          taskId,
          filename: filename.replace(/[\\/\r\n]/g, "_").slice(0, 200) || "image",
          mime,
          size: bytes.length,
          createdAt: nowIso(),
        };
        const path = pathOf(attachment);
        if (!path) throw new AppError("VALIDATION", "Not an image id the board could have given");
        mkdirSync(join(path, ".."), { recursive: true });
        writeFileSync(path, bytes);
        try {
          repos.attachments.insert(attachment);
        } catch (error) {
          rmSync(path, { force: true });
          throw error;
        }
        if (taskId !== null) fx.detail(taskId);
        return attachment;
      });
    },

    uploadFromPaths(taskId, paths) {
      if (deps.agentPaths === false) throw needsRunner("Attaching images by their path");
      return this.uploadFiles(taskId, paths.map(readImageFile));
    },

    uploadFiles(taskId, files) {
      const stored: TaskAttachment[] = [];
      try {
        for (const file of files) stored.push(this.upload({ taskId, ...file }));
      } catch (error) {
        // One failed write (disk, database) must not leave the earlier ones attached to nothing.
        this.discard(stored.map((a) => a.id));
        throw error;
      }
      return stored;
    },

    withoutFiles: () => repos.attachments.all().filter(lacksFile),

    lacksFile(id) {
      const attachment = repos.attachments.get(id);
      return attachment !== null && lacksFile(attachment);
    },

    keepFetched(id, mime, bytes) {
      const ext = attachmentExtension(mime);
      if (!ext || !isAttachmentPathId(id) || !matchesMime(mime, bytes)) {
        throw new AppError("VALIDATION", `That isn't an image this machine can keep (${id})`);
      }
      const folder = join(dir, FETCHED_DIR);
      mkdirSync(folder, { recursive: true });
      const path = join(folder, `${id}.${ext}`);
      writeFileSync(`${path}.part`, bytes);
      renameSync(`${path}.part`, path);
      return path;
    },

    putFile(id, bytes) {
      // Read now: an unclaimed image may have got a task, and with it another folder, while its bytes were on the way.
      const attachment = get(id);
      const path = pathOf(attachment);
      if (!path || bytes.length !== attachment.size || !matchesMime(attachment.mime, bytes)) {
        throw new AppError("VALIDATION", `Those aren't the bytes of the image ${attachment.filename}`);
      }
      mkdirSync(join(path, ".."), { recursive: true });
      // Moved into place, so nobody is served half of it.
      writeFileSync(`${path}.part`, bytes);
      renameSync(`${path}.part`, path);
    },

    discard(ids) {
      core.write((fx) => {
        for (const id of ids) {
          const attachment = repos.attachments.get(id);
          if (!attachment) continue;
          const path = pathOf(attachment);
          if (path) rmSync(path, { force: true });
          repos.attachments.delete(id);
          if (attachment.taskId) fx.detail(attachment.taskId);
        }
      });
    },

    get,

    read(id) {
      const attachment = get(id);
      const path = pathOf(attachment);
      if (!path || !existsSync(path)) throw notFound("Attachment file", id);
      return { attachment, bytes: readFileSync(path) };
    },

    forTask: (taskId) =>
      repos.attachments.forTask(taskId).flatMap((a) => {
        const path = pathOf(a);
        return path ? [{ ...a, path }] : [];
      }),

    claim(taskId, text) {
      for (const id of attachmentIdsIn(text)) moveToTask(id, taskId);
    },

    forLaunch(ids, taskId) {
      return [...new Set(ids)].map((id) => {
        const attachment = repos.attachments.get(id);
        const path = attachment ? pathOf(attachment) : null;
        if (!attachment || !path || !existsSync(path)) {
          throw new AppError("VALIDATION", "An image was removed before the launch; paste it again");
        }
        if (attachment.taskId !== null && attachment.taskId !== taskId) {
          throw new AppError("VALIDATION", "An image belongs to another task");
        }
        return { ...attachment, path };
      });
    },

    claimIds(taskId, ids) {
      core.write((fx) => {
        for (const id of ids) moveToTask(id, taskId);
        fx.detail(taskId);
      });
      return this.forLaunch(ids, taskId);
    },

    readForBoard(id, taskId) {
      if (!isAttachmentPathId(id) || !isAttachmentPathId(taskId)) throw notFound("Attachment", id);
      const attachment = repos.attachments.get(id);
      if (attachment) {
        if (attachment.taskId !== taskId) throw notFound("Attachment", id);
        const { bytes } = this.read(id);
        return { filename: attachment.filename, mime: attachment.mime, bytes };
      }
      for (const [mime, ext] of Object.entries(ATTACHMENT_EXTENSIONS)) {
        const path = join(dir, taskId, `${id}.${ext}`);
        if (existsSync(path)) return { filename: `${id}.${ext}`, mime, bytes: readFileSync(path) };
      }
      throw notFound("Attachment", id);
    },

    keepFilesOf(taskId) {
      if (!isAttachmentPathId(taskId)) return;
      const folder = join(dir, taskId);
      if (!existsSync(folder)) return;
      const now = new Date();
      utimesSync(folder, now, now);
    },

    removeFilesOf(taskId) {
      if (!isAttachmentPathId(taskId)) return;
      rmSync(join(dir, taskId), { recursive: true, force: true });
    },

    sweep() {
      lastSweep = Date.now();
      const cutoff = new Date(core.now().getTime() - PENDING_TTL_MS).toISOString();
      for (const attachment of repos.attachments.orphansBefore(cutoff)) {
        const path = pathOf(attachment);
        if (path) rmSync(path, { force: true });
        repos.attachments.delete(attachment.id);
      }
      if (!existsSync(dir)) return;
      for (const name of readdirSync(dir)) {
        if (name === PENDING_DIR || name === FETCHED_DIR || repos.tasks.getAny(name)) continue;
        // A task a runner gave back keeps its files a day, so the board can still copy them (`keepFilesOf`).
        const path = join(dir, name);
        if (statSync(path).mtimeMs > Date.now() - PENDING_TTL_MS) continue;
        rmSync(path, { recursive: true, force: true });
      }
      // Another server's images kept for agents here: fetched again whenever they are needed, so a day is plenty.
      const fetched = join(dir, FETCHED_DIR);
      if (existsSync(fetched)) {
        for (const name of readdirSync(fetched)) {
          const path = join(fetched, name);
          if (statSync(path).mtimeMs <= Date.now() - PENDING_TTL_MS) rmSync(path, { force: true });
        }
      }
      // Files waiting for a task whose row is gone: a whole-board restore swaps the database, and a crash between
      // writing a file and its row leaves one too. Old enough that an upload still being recorded isn't caught.
      const pending = join(dir, PENDING_DIR);
      if (!existsSync(pending)) return;
      for (const name of readdirSync(pending)) {
        const path = join(pending, name);
        if (repos.attachments.get(name.split(".")[0]!) || statSync(path).mtimeMs > Date.now() - PENDING_TTL_MS)
          continue;
        rmSync(path, { force: true });
      }
    },
  };
}

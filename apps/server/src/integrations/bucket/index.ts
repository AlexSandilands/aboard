import type { BucketStatus, TaskAttachment } from "@repo/contracts";
import type { BucketConfig } from "../../bucketConfig.ts";
import { AppError } from "../../errors.ts";
import { scrub } from "../../logging.ts";
import { imageFile, type ImageCopiesService } from "../../services/imageCopies.ts";
import type { Services } from "../../services/types.ts";
import { logInfo, type Logger } from "../util.ts";
import { offerToLitestream, readDatabaseCopy, type DatabaseCopy } from "./databaseCopy.ts";
import type { BucketStore } from "./s3.ts";
import { track } from "../loopMonitor.ts";

/** How often the board is checked for images to copy. A check that finds none asks the bucket nothing. */
const LOOK_EVERY_MS = 5_000;
/** How long after a failure the bucket is tried again. */
const RETRY_MS = 60_000;
/** How often the record of the copies is checked against what the bucket has. */
const COMPARE_EVERY_MS = 24 * 60 * 60 * 1000;
/** How often the images on the board are checked for a file on disk, which takes a look at each. */
const MISSING_EVERY_MS = 60_000;
/** How often the database's copy is looked at, once there is one. */
const DATABASE_EVERY_MS = 60_000;
/** How often the copy of an archived board's database is looked at once it is whole: nothing changes there. */
const ARCHIVED_DATABASE_EVERY_MS = 60 * 60 * 1000;
/** Failures after which a pass gives up: then it is the bucket, not one image. */
const MAX_FAILURES = 3;

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The copies of a cloud server in its bucket: it makes the images' itself, and watches Litestream's of the database. */
export interface BucketIntegration {
  status(): BucketStatus;
  /** Fetches the image's file if this server hasn't got it. One that can't be had is left missing. */
  bringImage(id: string): Promise<void>;
  /** One round of fetching, copying and deleting images; joins one that is going. */
  pass(): Promise<void>;
  start(): void;
  stop(): void;
}

export function createBucketIntegration(deps: {
  bucket: BucketConfig;
  store: BucketStore;
  services: () => Services;
  dbPath: string;
  /** The board is archived: its images are still copied, and nothing is written to its database. */
  readOnly?: boolean;
  /** Why the list of boards beside this one's database isn't in the bucket, which is this board's trouble too. */
  listProblem?: () => string | null;
  log?: Logger;
  now?: () => Date;
}): BucketIntegration {
  const { store } = deps;
  const log = deps.log ?? console;
  const now = deps.now ?? (() => new Date());
  const folder = deps.bucket.images;
  const keyOf = (file: string) => `${folder}/${file}`;

  let remembered: ImageCopiesService | null = null;
  const copies = (): ImageCopiesService => {
    const { imageCopies } = deps.services();
    return deps.readOnly ? (remembered ??= imageCopies.remembered()) : imageCopies;
  };

  const startedAt = now();
  let database: DatabaseCopy = { lastCopiedAt: null, problem: null, taken: false };
  let imagesError: string | null = null;
  /** Images without a file here that the bucket doesn't have either, or only damaged. Asked for again after each comparison. */
  const notThere = new Set<string>();
  const fetching = new Map<string, Promise<void>>();
  let nextLook = 0;
  let nextCompare = 0;
  let nextMissing = 0;
  let nextDatabase = 0;
  let inFlight: Promise<void> | null = null;
  let timer: NodeJS.Timeout | null = null;

  const fetchImage = async (image: Pick<TaskAttachment, "id" | "mime" | "filename">): Promise<void> => {
    const file = imageFile(image);
    if (!file) return;
    const bytes = await store.get(keyOf(file));
    if (!bytes) {
      notThere.add(image.id);
      return;
    }
    const { attachments } = deps.services();
    // Deleted, or put back by a restore, while its bytes were on the way.
    if (!attachments.lacksFile(image.id)) return;
    try {
      attachments.putFile(image.id, bytes);
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      // A damaged copy is that image's trouble, not the bucket's: as good as one that isn't there.
      log.warn(scrub(`[bucket] couldn't bring back an image: ${error.message}`));
      notThere.add(image.id);
    }
  };
  /** A page asks for one while the pass is bringing it: one request does for both. */
  const fetchOnce = (image: TaskAttachment): Promise<void> => {
    let going = fetching.get(image.id);
    if (!going) {
      going = fetchImage(image).finally(() => fetching.delete(image.id));
      fetching.set(image.id, going);
    }
    return going;
  };

  const compare = async () => {
    const files = await store.list(`${folder}/`);
    const at = now().toISOString();
    copies().found(new Map(files.map((f) => [f.key.slice(folder.length + 1), f.lastModified || at])));
    notThere.clear();
  };

  const images = async () => {
    const at = now().getTime();
    if (at < nextLook) return;
    const { attachments } = deps.services();
    const imageCopies = copies();
    let failures = 0;
    let lastFailure: string | null = null;
    /** Runs `work` for each, one at a time, going on past a failure until the pass has had too many. */
    const each = async <T>(items: readonly T[], work: (item: T) => Promise<void>): Promise<number> => {
      let done = 0;
      for (const item of items) {
        if (failures >= MAX_FAILURES) return done;
        try {
          await work(item);
          done += 1;
        } catch (error) {
          failures += 1;
          lastFailure = messageOf(error);
        }
      }
      return done;
    };
    if (at >= nextCompare) {
      await each([null], compare);
      if (failures === 0) nextCompare = at + COMPARE_EVERY_MS;
      else failures = MAX_FAILURES;
    }
    if (at >= nextMissing) {
      nextMissing = at + MISSING_EVERY_MS;
      const missing = attachments.withoutFiles().filter((image) => !notThere.has(image.id));
      const asked = await each(missing, fetchOnce);
      const brought = asked - missing.filter((image) => notThere.has(image.id)).length;
      if (brought > 0) logInfo(log, "bucket", `brought back ${brought} image${brought === 1 ? "" : "s"}`);
    }

    await each(imageCopies.waiting(), async (image) => {
      // Deleted since the list was made, or without a file, which is the bucket's to give.
      if (attachments.lacksFile(image.id)) return;
      let bytes: Buffer;
      try {
        ({ bytes } = attachments.read(image.id));
      } catch {
        return;
      }
      await store.put(keyOf(imageFile(image)!), bytes, image.mime);
      imageCopies.copied(image);
    });
    await each(imageCopies.expired(), async ({ id, file }) => {
      await store.delete(keyOf(file));
      imageCopies.forget(id);
    });

    if (lastFailure !== null && lastFailure !== imagesError)
      log.warn(scrub(`[bucket] images: ${lastFailure as string}`));
    imagesError = lastFailure;
    nextLook = lastFailure === null ? 0 : at + RETRY_MS;
  };

  const lookAtDatabase = async () => {
    const at = now();
    if (at.getTime() < nextDatabase) return;
    nextDatabase = at.getTime() + DATABASE_EVERY_MS;
    try {
      database = await readDatabaseCopy({ dbPath: deps.dbPath, bucket: deps.bucket, store, startedAt, now: at });
      // An archived board's was closed, which writes the file as well.
      if (!database.taken && !deps.readOnly) {
        try {
          offerToLitestream(deps.dbPath);
        } catch (error) {
          // Locked again, say: the next look offers it once more. The bucket itself was read.
          log.warn(scrub(`[bucket] couldn't offer the database to Litestream: ${messageOf(error)}`));
        }
      }
      // Litestream is starting: the first copy is seconds away.
      if (database.lastCopiedAt === null && database.problem === null) nextDatabase = 0;
      else if (deps.readOnly && database.problem === null) nextDatabase = at.getTime() + ARCHIVED_DATABASE_EVERY_MS;
    } catch (error) {
      database = { ...database, problem: messageOf(error) };
    }
  };

  const round = async () => {
    try {
      await Promise.all([images(), lookAtDatabase()]);
    } catch (error) {
      // The board's own failure, such as a full disk; the next look tries again.
      imagesError = messageOf(error);
      nextLook = now().getTime() + RETRY_MS;
      log.warn(scrub(`[bucket] images: ${imagesError}`));
    } finally {
      inFlight = null;
    }
  };
  const pass = () => (inFlight ??= track("copies to the bucket", round));

  return {
    status() {
      const { attachments } = deps.services();
      const { copied, lastCopiedAt } = copies().summary();
      const missing = attachments.withoutFiles().length;
      return {
        name: deps.bucket.name,
        database: {
          lastCopiedAt: database.lastCopiedAt,
          error: database.problem ?? deps.listProblem?.() ?? null,
          waiting: database.lastCopiedAt === null ? 1 : 0,
        },
        images: {
          copied,
          waiting: copies()
            .waiting()
            .filter((image) => !attachments.lacksFile(image.id)).length,
          missing,
          lastCopiedAt,
          error: imagesError,
        },
      };
    },

    async bringImage(id) {
      const { attachments } = deps.services();
      if (!attachments.lacksFile(id)) return;
      try {
        await fetchOnce(attachments.get(id));
      } catch (error) {
        log.warn(scrub(`[bucket] couldn't bring back an image: ${messageOf(error)}`));
      }
    },

    pass,
    start() {
      if (timer) return;
      timer = setInterval(() => void pass(), LOOK_EVERY_MS).unref();
      void pass();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

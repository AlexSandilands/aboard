import {
  backupFailure,
  BRAND,
  deployKeyFailure,
  type BackedUpBoard,
  type Backups,
  type BucketStatus,
  type DeployKeyCheck,
  type OpenRepository,
  type SessionInfo,
} from "@repo/contracts";

// The words of Settings › Backups (docs/features/backup.md#the-page).

const plural = (n: number, one: string): string => `${n.toLocaleString()} ${one}${n === 1 ? "" : "s"}`;

/** Midnight at the start of the day `days` before `now`'s. */
const dayStart = (now: Date, days = 0): number =>
  new Date(now.getFullYear(), now.getMonth(), now.getDate() - days).getTime();

/** `21 December`, in the reader's own order, with the year when it isn't this one. */
const dateLabel = (at: Date, now: Date, locale?: string): string =>
  at.toLocaleDateString(locale, {
    day: "numeric",
    month: "long",
    ...(at.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  });

/** `22 minutes ago`, `yesterday`, `on 21 December`: what follows "Backed up" or "is from". */
export function agoWords(iso: string, now: Date, locale?: string): string {
  const at = new Date(iso);
  const minutes = Math.floor((now.getTime() - at.getTime()) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${plural(minutes, "minute")} ago`;
  if (at.getTime() >= dayStart(now)) return `${plural(Math.floor(minutes / 60), "hour")} ago`;
  if (at.getTime() >= dayStart(now, 1)) return "yesterday";
  return `on ${dateLabel(at, now, locale)}`;
}

/** `Today, 14:05`: a backup to choose. */
export function momentLabel(iso: string, now: Date, locale?: string, seconds = false): string {
  const at = new Date(iso);
  const day =
    at.getTime() >= dayStart(now)
      ? "Today"
      : at.getTime() >= dayStart(now, 1)
        ? "Yesterday"
        : dateLabel(at, now, locale);
  const time = at.toLocaleTimeString(locale, {
    hour: "2-digit",
    minute: "2-digit",
    ...(seconds ? { second: "2-digit" } : {}),
  });
  return `${day}, ${time}`;
}

/** Where the boards are, for a Cortex that is backed up nowhere. */
export function onlyPlace(session: Pick<SessionInfo, "local" | "signIn"> | undefined): string {
  if (session?.local) return "this computer";
  return session?.signIn === "local" ? "the computer Cortex runs on" : "the server Cortex is hosted on";
}

export interface BackupNow {
  tone: "success" | "warning" | "muted";
  title: string;
  line: string;
  /** What else is wrong while the backup itself works: boards it left out. */
  notes: string[];
  /** What the button does: the one thing there is to do about it. `confirm` is the owner's to choose, beside another repository. */
  action: "run" | "replace" | "connect" | "confirm" | null;
}

/** Whether GitHub turned away the key itself, which only another key helps with. */
const needsKey = (error: string): boolean => ["key_missing", "read_only"].includes(deployKeyFailure(error));

/** What went wrong with the bucket's copies; null when all is well. */
export const bucketProblem = ({ database, images }: BucketStatus): string | null => database.error ?? images.error;

/** What isn't known to be in the bucket yet, as `1 board and 2 images`; null when it has everything. */
export function bucketLacks({ database, images }: BucketStatus): string | null {
  const pictures = images.waiting + images.missing;
  const left = [
    database.waiting > 0 ? plural(database.waiting, "board") : null,
    pictures > 0 ? plural(pictures, "image") : null,
  ].filter((part) => part !== null);
  return left.length > 0 ? left.join(" and ") : null;
}

/** Whether everything is backed up, and what to do when it isn't. GitHub speaks first: it is what can be restored from. */
export function backupNow(
  { bucket, repository, status, unread, boards, waiting }: Backups,
  { place, now, locale }: { place: string; now: Date; locale?: string | undefined },
): BackupNow {
  const what = [
    ...(boards > 0 ? [`${plural(boards, "board")}, with ${boards === 1 ? "its" : "their"} settings and history.`] : []),
    ...(waiting > 0 ? [`The next backup adds ${plural(waiting, boards > 0 ? "new board" : "board")}.`] : []),
  ].join(" ");
  const notes = unread.map(({ name, since, saved }) =>
    saved
      ? `${name} hasn't been backed up since ${sinceWords(since, now, locale)}, as it can't be read. Its last backup is kept.`
      : `${name} isn't backed up, as it can't be read.`,
  );
  const bucketError = bucket && bucketProblem(bucket);
  const lacks = bucket && bucketLacks(bucket);
  if (!repository) {
    if (!bucket) {
      return {
        tone: "warning",
        title: "Nothing is backed up",
        line: `Your boards are only on ${place}. If its disk fails, they're gone.`,
        notes: [],
        action: "connect",
      };
    }
    const at = bucket.database.lastCopiedAt;
    if (bucketError) {
      return {
        tone: "warning",
        title: "The last backup failed",
        line: `The storage bucket has a problem. ${at ? `The last good copy is from ${dayWords(at, now, locale)}.` : "Nothing has been copied yet."}`,
        notes: [],
        action: null,
      };
    }
    if (lacks) {
      return {
        tone: "muted",
        title: at ? "Not everything is backed up yet" : "Not backed up yet",
        line: `The storage bucket isn't known to have ${lacks} yet. Your host keeps a copy as things change.`,
        notes: [],
        action: null,
      };
    }
    return {
      tone: at ? "success" : "muted",
      title: at ? `Backed up ${agoWords(at, now, locale)}` : "Not backed up yet",
      line: `${what} Your host keeps a copy as things change.`,
      notes: [],
      action: null,
    };
  }
  const { lastSuccessAt: good, lastError } = status;
  const error = repository.keyReadable
    ? lastError && backupFailure(lastError)
    : "The key can't be read any more, because Cortex's cookie secret changed.";
  // What the bucket still does while nothing gets to GitHub.
  const meanwhile =
    bucket && !bucketError
      ? [lacks ? `The bucket isn't known to have ${lacks} yet.` : "The bucket is still up to date."]
      : [];
  if (repository.keyReadable && repository.held) {
    return {
      tone: "warning",
      title: "Backups are paused",
      line: [`Your boards would all go to ${repository.name} now. ${HELD[repository.held]}`, ...meanwhile].join(" "),
      notes,
      action: "confirm",
    };
  }
  if (error) {
    return {
      tone: "warning",
      title: "The last backup failed",
      line: [
        error,
        // One taken over from a board has backups there already, though not when the last one was.
        ...(good
          ? [`The last good one is from ${dayWords(good, now, locale)}.`]
          : boards > 0
            ? []
            : ["None has worked yet."]),
        ...meanwhile,
      ].join(" "),
      notes,
      action: !repository.keyReadable || needsKey(lastError ?? "") ? "replace" : "run",
    };
  }
  return {
    tone: good ? (notes.length > 0 || bucketError ? "warning" : "success") : "muted",
    title: good
      ? `Backed up ${agoWords(good, now, locale)}`
      : boards > 0
        ? "Waiting for the next backup"
        : "Not backed up yet",
    line: `${what} Changes are saved every hour.`.trim(),
    notes: bucketError ? [...notes, "The storage bucket has a problem."] : notes,
    action: "run",
  };
}

/** `yesterday`, `a moment ago`, `21 December`: what follows "is from". */
const dayWords = (iso: string, now: Date, locale?: string): string =>
  agoWords(iso, now, locale).replace(/^on /, "").replace("just now", "a moment ago");
/** `14:05`, `yesterday`, `21 December`: what follows "since". */
const sinceWords = (iso: string, now: Date, locale?: string): string =>
  new Date(iso).getTime() >= dayStart(now)
    ? new Date(iso).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" })
    : dayWords(iso, now, locale);

/** What isn't in the bucket yet, and why; null when all of it is. */
export function bucketLeft({ database, images }: BucketStatus): string | null {
  const left = [
    database.waiting > 0 ? `${plural(database.waiting, "board")} not known to be copied` : null,
    images.waiting > 0 ? `${plural(images.waiting, "image")} still to copy` : null,
    images.missing > 0 ? `${plural(images.missing, "image")} without a file on the server` : null,
  ].filter((part) => part !== null);
  return left.length > 0 ? `${left.join(", ")}.` : null;
}

export const PUBLIC_REPOSITORY =
  "This repository is public: anybody can read your boards in it. Make it private on GitHub, under Settings → General.";

/** What the owner is told, and has to go on with, before anything goes to a repository that may not be private. */
export const OPEN_REPOSITORY: Record<OpenRepository, string> = {
  public: PUBLIC_REPOSITORY,
  unknown:
    "GitHub didn't say whether this repository is private. If it is public, anybody can read your boards in it. Look on GitHub first.",
};

/** Why nothing goes to a repository that became every board's at the update, and what its owner can do. */
const HELD: Record<OpenRepository, string> = {
  public:
    "It is public, so anybody could read them. Nothing is sent until you make it private on GitHub, connect a private one, or back up anyway.",
  unknown:
    "GitHub didn't say whether it is private. If it is public, anybody could read them, so look on GitHub first. Nothing is sent until you back up anyway, or GitHub says that it is private.",
};

/** What boards brought back do to a Cortex that has only the empty board it started with. */
export const starterMakesWay = (boards: number): string =>
  `The empty board you started with makes way for ${boards === 1 ? "it" : "them"}, and Cortex's settings and automations are replaced by the backup's.`;

/** GitHub's page for a new repository, filled in: private, and named after the product. */
export const NEW_REPOSITORY_URL = `https://github.com/new?${new URLSearchParams({
  name: `${BRAND.id}-backup`,
  description: `Backups of ${BRAND.name}`,
  visibility: "private",
}).toString()}`;

/** A check or outcome in words. */
export interface Verdict {
  tone: "warning" | "error";
  message: string;
}

/** What stands in the way of backing up with the key; null when nothing does. */
export function keyProblem(check: DeployKeyCheck): Verdict | null {
  switch (check.status) {
    case "key_missing":
      return {
        tone: "warning",
        message:
          "GitHub doesn't know this key yet. Add it on the deploy keys page, then try again. If that page isn't " +
          "found, the repository's address is wrong.",
      };
    case "read_only":
      return {
        tone: "warning",
        message:
          "The key can read the repository but not write to it. GitHub can't change that afterwards: delete the key " +
          "there, and add it again with Allow write access ticked.",
      };
    case "not_found":
      return {
        tone: "error",
        message:
          "GitHub knows this key, but not for this repository. It was added to another one, or this one is gone.",
      };
    case "error":
      return { tone: "error", message: backupFailure(check.message ?? "") };
    case "ready":
      return check.content === "other"
        ? {
            tone: "error",
            message: "The repository holds other files. Use an empty one, or one that already holds backups.",
          }
        : null;
  }
}

/** The boards in the repository that aren't on Cortex, as themselves or brought back before. */
export const goneBoards = (boards: readonly BackedUpBoard[]): BackedUpBoard[] =>
  boards.filter(({ boardId, broughtBackAs }) => boardId === null && broughtBackAs === null);

/** `184 tasks · Saved 21 December by laptop`. */
export function savedLine(
  { tasks, savedAt, savedBy, archived }: Pick<BackedUpBoard, "tasks" | "savedAt" | "savedBy" | "archived">,
  now: Date,
  locale?: string,
): string {
  const saved = savedAt ? `Saved ${dayWords(savedAt, now, locale)}${savedBy ? ` by ${savedBy}` : ""}` : null;
  return [tasks === 0 ? "No tasks" : plural(tasks, "task"), saved, archived ? "Archived" : null]
    .filter((part) => part !== null)
    .join(" · ");
}

/** What the window that offers a repository's boards says: just connected, or opened from Restore. */
export function foundWords(count: number, connecting: boolean): { title: string; description: string } {
  const one = count === 1;
  return {
    title: connecting
      ? `This repository already has ${plural(count, "board")}`
      : `${plural(count, "board")} ${one ? "isn't" : "aren't"} here now`,
    description: one
      ? "Bring it back here? It is added as a board, as it was last saved."
      : "Bring them back here? Each is added as a board, as it was last saved.",
  };
}

import { type Backups, type BucketStatus } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { backupNow } from "./backups.logic";

const NOW = new Date("2026-12-24T15:00:00");
const REFUSED = "git pull: git@github.com: Permission denied (publickey).";

const bucketOf = (
  over: { at?: string | null; error?: string; waiting?: number; images?: Partial<BucketStatus["images"]> } = {},
) => ({
  name: "board-backups",
  database: {
    lastCopiedAt: over.at === undefined ? "2026-12-24T14:56:00" : over.at,
    error: over.error ?? null,
    waiting: over.waiting ?? (over.at === null ? 3 : 0),
  },
  images: { copied: 3, waiting: 0, missing: 0, lastCopiedAt: null, error: null, ...over.images },
});
const repository = { name: "kay/b", url: "", keysUrl: "", keyReadable: true, public: false, held: null };
const status = { running: false, lastRunAt: null, lastSuccessAt: null, lastError: null, failingSince: null };
const GOOD = { ...status, lastRunAt: "2026-12-24T14:38:00", lastSuccessAt: "2026-12-24T14:38:00" };
const failed = (lastError: string, lastSuccessAt: string | null = "2026-12-23T18:05:00") => ({
  ...status,
  lastRunAt: "2026-12-24T14:38:00",
  lastSuccessAt,
  lastError,
});
const now = (over: Partial<Backups>, place = "this computer") =>
  backupNow(
    { bucket: null, repository, status: GOOD, unread: [], boards: 3, waiting: 0, starter: false, ...over },
    { place, now: NOW, locale: "en-GB" },
  );

describe("the status, on the owner's computer", () => {
  it("warns that nothing is backed up", () => {
    expect(now({ repository: null, status })).toEqual({
      tone: "warning",
      title: "Nothing is backed up",
      line: "Your boards are only on this computer. If its disk fails, they're gone.",
      notes: [],
      action: "connect",
    });
  });

  it("says why it failed, and offers a new key only where that helps", () => {
    expect(now({ status: failed(REFUSED) })).toEqual({
      tone: "warning",
      title: "The last backup failed",
      line: "GitHub refused the key: it was deleted there. The last good one is from yesterday.",
      notes: [],
      action: "replace",
    });
    const readOnly = failed("ERROR: The key you are authenticating with has been marked as read only.");
    expect(now({ status: readOnly })).toMatchObject({
      action: "replace",
      line: expect.stringContaining("can't write"),
    });
    const gone = failed("ERROR: Repository not found.", "2026-12-20T10:00:00");
    expect(now({ status: gone })).toMatchObject({
      action: "run",
      line: expect.stringMatching(/deleted or renamed\. The last good one is from 20 December\.$/),
    });
    const offline = failed("ssh: Could not resolve hostname github.com", null);
    expect(now({ status: offline, boards: 0 }).line).toBe("GitHub can't be reached. None has worked yet.");
    expect(now({ status: offline }).line).toBe("GitHub can't be reached.");
    expect(now({ repository: { ...repository, keyReadable: false } })).toMatchObject({
      title: "The last backup failed",
      action: "replace",
    });
  });

  it("names a board it had to leave out", () => {
    const unread = [{ id: "a", name: "Home", since: "2026-12-23T12:00:00", error: "malformed", saved: true }];
    expect(now({ unread })).toMatchObject({
      tone: "warning",
      title: "Backed up 22 minutes ago",
      notes: ["Home hasn't been backed up since yesterday, as it can't be read. Its last backup is kept."],
      action: "run",
    });
    expect(now({ unread: [{ ...unread[0]!, saved: false }] })).toMatchObject({
      notes: ["Home isn't backed up, as it can't be read."],
    });
  });
});

describe("the status with a bucket", () => {
  it("says that backups wait for the owner, and that the bucket goes on, before why the last one didn't run", () => {
    const held = (open: "public" | "unknown") => ({ ...repository, held: open });
    const paused = now({ bucket: bucketOf(), repository: held("public"), status: failed("It is public", null) });
    expect(paused).toMatchObject({ tone: "warning", title: "Backups are paused", action: "confirm" });
    expect(paused.line).toMatch(/^Your boards would all go to kay\/b now\. It is public, .* still up to date\.$/);
    expect(now({ repository: held("unknown") }).line).toContain("GitHub didn't say whether it is private");
    // Going on wouldn't help without a key.
    expect(now({ repository: { ...held("public"), keyReadable: false } }).action).toBe("replace");
  });

  it("doesn't say the bucket has everything before it does", () => {
    const alone = (bucket: BucketStatus) => now({ bucket, repository: null, status });
    expect(alone(bucketOf({ waiting: 1 }))).toEqual({
      tone: "muted",
      title: "Not everything is backed up yet",
      line: "The storage bucket isn't known to have 1 board yet. Your host keeps a copy as things change.",
      notes: [],
      action: null,
    });
    expect(alone(bucketOf({ at: null })).line).toContain("isn't known to have 3 boards yet");
    expect(alone(bucketOf({ images: { waiting: 1, missing: 1 } })).title).toBe("Not everything is backed up yet");

    const failing = (bucket: BucketStatus) => now({ bucket, status: failed(REFUSED) }).line;
    expect(failing(bucketOf({ at: null }))).toMatch(/The bucket isn't known to have 3 boards yet\.$/);
    expect(failing(bucketOf({ waiting: 1, images: { waiting: 2 } }))).toMatch(/have 1 board and 2 images yet\.$/);
    expect(failing(bucketOf({ images: { missing: 1 } }))).not.toContain("up to date");
  });

  it("warns of the bucket while GitHub works", () => {
    expect(now({ bucket: bucketOf({ images: { error: "403" } }) })).toMatchObject({
      tone: "warning",
      title: "Backed up 22 minutes ago",
      notes: ["The storage bucket has a problem."],
    });
  });
});

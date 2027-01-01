import { type Backups, type BucketStatus } from "@repo/contracts";
import { expect, it } from "vitest";
import { type BackupNow, backupNow } from "./backups.logic";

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
const now = (over: Partial<Backups>) =>
  backupNow(
    { bucket: null, repository, status: GOOD, unread: [], boards: 3, waiting: 0, starter: false, ...over },
    { place: "this computer", now: NOW, locale: "en-GB" },
  );

const behind = bucketOf({ waiting: 1 });
const broken = bucketOf({ error: "403" });
const paused = { ...repository, held: "public" as const };
const unread = [{ id: "a", name: "Home", since: "2026-12-23T12:00:00", error: "malformed", saved: true }];

it.each<[string, Partial<Backups>, [BackupNow["tone"], BackupNow["action"]]]>([
  ["nothing is connected", { repository: null, status }, ["warning", "connect"]],
  ["the last one worked", {}, ["success", "run"]],
  ["none has run yet", { status }, ["muted", "run"]],
  ["GitHub refused the key", { status: failed(REFUSED) }, ["warning", "replace"]],
  ["the key can only read", { status: failed("ERROR: marked as read only.") }, ["warning", "replace"]],
  ["the key can't be read here", { repository: { ...repository, keyReadable: false } }, ["warning", "replace"]],
  ["the repository is gone", { status: failed("ERROR: Repository not found.") }, ["warning", "run"]],
  ["GitHub can't be reached", { status: failed("Could not resolve hostname github.com", null) }, ["warning", "run"]],
  ["a board couldn't be read", { unread }, ["warning", "run"]],
  ["it waits for the owner", { repository: paused }, ["warning", "confirm"]],
  // Going on wouldn't help without a key.
  ["it waits, and has no key", { repository: { ...paused, keyReadable: false } }, ["warning", "replace"]],
  ["only the bucket has them", { bucket: bucketOf(), repository: null, status }, ["success", null]],
  ["the bucket is behind", { bucket: behind, repository: null, status }, ["muted", null]],
  ["the bucket has nothing yet", { bucket: bucketOf({ at: null }), repository: null, status }, ["muted", null]],
  ["the bucket misses an image", { bucket: bucketOf({ images: { missing: 1 } }), repository: null }, ["muted", null]],
  ["the bucket fails", { bucket: broken, repository: null, status }, ["warning", null]],
  ["the bucket fails beside GitHub", { bucket: broken }, ["warning", "run"]],
  ["GitHub fails beside the bucket", { bucket: bucketOf(), status: failed(REFUSED) }, ["warning", "replace"]],
])("says whether the boards are backed up, and what to do about it, when %s", (_, backups, expected) => {
  const { tone, action } = now(backups);
  expect([tone, action]).toEqual(expected);
});

it("calls the bucket up to date only when it has everything, while GitHub fails", () => {
  const upToDate = (bucket: BucketStatus) => now({ bucket, status: failed(REFUSED) }).line.includes("up to date");
  const behindOrBroken = [behind, broken, bucketOf({ at: null }), bucketOf({ images: { missing: 1 } })];
  expect([bucketOf(), ...behindOrBroken].map(upToDate)).toEqual([true, false, false, false, false]);
});

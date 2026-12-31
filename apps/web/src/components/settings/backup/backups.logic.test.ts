import {
  goneBoards,
  keyProblem,
  NEW_REPOSITORY_URL,
  type BackedUpBoard,
  type Backups,
  type BucketStatus,
  type DeployKeyCheck,
} from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { agoWords, backupNow, bucketLeft, foundWords, onlyPlace, savedLine, starterMakesWay } from "./backups.logic";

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

  it("says when it last worked and what is in it", () => {
    expect(now({})).toEqual({
      tone: "success",
      title: "Backed up 22 minutes ago",
      line: "3 boards, with their settings and history. Changes are saved every hour.",
      notes: [],
      action: "run",
    });
    expect(now({ boards: 1 }).line).toMatch(/^1 board, with its settings/);
    expect(now({ status, boards: 0 })).toMatchObject({ tone: "muted", title: "Not backed up yet", action: "run" });
    // Taken over from a board: there are backups, though not known from when.
    expect(now({ status })).toMatchObject({ tone: "muted", title: "Waiting for the next backup", action: "run" });
  });

  it("counts no board that isn't in a backup yet", () => {
    expect(now({ waiting: 2 }).line).toBe(
      "3 boards, with their settings and history. The next backup adds 2 new boards. Changes are saved every hour.",
    );
    expect(now({ status, boards: 0, waiting: 1 }).line).toBe(
      "The next backup adds 1 board. Changes are saved every hour.",
    );
    // Only the empty board a new Cortex starts with, beside others' backups.
    expect(now({ boards: 0 }).line).toBe("Changes are saved every hour.");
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
  it("goes by the bucket alone without a repository", () => {
    expect(now({ bucket: bucketOf(), repository: null, status })).toEqual({
      tone: "success",
      title: "Backed up 4 minutes ago",
      line: "3 boards, with their settings and history. Your host keeps a copy as things change.",
      notes: [],
      action: null,
    });
    expect(now({ bucket: bucketOf({ at: null }), repository: null, status }).title).toBe("Not backed up yet");
    expect(now({ bucket: bucketOf({ error: "403" }), repository: null, status })).toMatchObject({
      tone: "warning",
      title: "The last backup failed",
      line: "The storage bucket has a problem. The last good copy is from 4 minutes ago.",
    });
  });

  it("says that backups wait for the owner, and that the bucket goes on, before why the last one didn't run", () => {
    const held = (open: "public" | "unknown") => ({ ...repository, held: open });
    const paused = now({ bucket: bucketOf(), repository: held("public"), status: failed("It is public", null) });
    expect(paused).toMatchObject({ tone: "warning", title: "Backups are paused", action: "confirm" });
    expect(paused.line).toMatch(/^Your boards would all go to kay\/b now\. It is public, .* still up to date\.$/);
    expect(now({ repository: held("unknown") }).line).toContain("GitHub didn't say whether it is private");
    // Going on wouldn't help without a key.
    expect(now({ repository: { ...held("public"), keyReadable: false } }).action).toBe("replace");
  });

  it("says that the bucket still works while GitHub fails, and only then", () => {
    expect(now({ bucket: bucketOf(), status: failed(REFUSED) }).line).toMatch(/The bucket is still up to date\.$/);
    expect(now({ bucket: bucketOf({ error: "403" }), status: failed(REFUSED) }).line).not.toContain("bucket");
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

  it("counts what is still to come", () => {
    expect(bucketLeft(bucketOf())).toBeNull();
    expect(bucketLeft(bucketOf({ images: { waiting: 1, missing: 2 } }))).toBe(
      "1 image still to copy, 2 images without a file on the server.",
    );
    expect(bucketLeft(bucketOf({ waiting: 2 }))).toBe("2 boards not known to be copied.");
  });
});

it("says where the boards are", () => {
  expect(onlyPlace({ local: true, signIn: "local" })).toBe("this computer");
  expect(onlyPlace({ local: false, signIn: "local" })).toBe("the computer Cortex runs on");
  expect(onlyPlace({ local: false, signIn: "passkey" })).toBe("the server Cortex is hosted on");
});

it("words a time by how long ago it was", () => {
  const words = (iso: string) => agoWords(iso, NOW, "en-GB");
  expect(words("2026-12-24T14:59:30")).toBe("just now");
  expect(words("2026-12-24T14:59:00")).toBe("1 minute ago");
  expect(words("2026-12-24T09:00:00")).toBe("6 hours ago");
  expect(words("2026-12-23T23:00:00")).toBe("yesterday");
  expect(words("2026-12-22T23:00:00")).toBe("on 22 December");
  expect(words("2025-12-22T23:00:00")).toBe("on 22 December 2025");
});

describe("a key", () => {
  const check = (over: Partial<DeployKeyCheck>): DeployKeyCheck => ({
    status: "ready",
    message: null,
    content: "empty",
    public: false,
    ...over,
  });

  it("that can't push says what to do about it", () => {
    const of = (state: DeployKeyCheck["status"], message: string | null = null) =>
      keyProblem(check({ status: state, message }))?.message;
    expect(of("key_missing")).toContain("deploy keys page");
    expect(of("read_only")).toContain("Allow write access");
    expect(of("not_found")).toContain("not for this repository");
    expect(of("error", "ssh: connect to host github.com port 22: Connection timed out")).toBe(
      "GitHub can't be reached.",
    );
    expect(of("error", "")).not.toBe("");
  });

  it("opens an empty repository and one with backups, and nothing else", () => {
    expect(keyProblem(check({}))).toBeNull();
    expect(keyProblem(check({ content: "backup" }))).toBeNull();
    expect(keyProblem(check({ content: "other" }))?.tone).toBe("error");
  });
});

describe("boards found in the repository", () => {
  const board: BackedUpBoard = {
    folder: "main",
    name: "Main",
    color: 230,
    tasks: 184,
    savedAt: "2026-12-21T17:05:00",
    savedBy: "laptop",
    boardId: null,
    archived: false,
    broughtBackAs: null,
  };

  it("are those that aren't here, nor brought back", () => {
    const here = { ...board, boardId: "a" };
    expect(goneBoards([here, board, { ...board, broughtBackAs: "b" }])).toEqual([board]);
  });

  it("say what they hold and when they were saved", () => {
    expect(savedLine(board, NOW, "en-GB")).toBe("184 tasks · Saved 21 December by laptop");
    expect(savedLine({ ...board, tasks: 0, savedBy: null, archived: true }, NOW, "en-GB")).toBe(
      "No tasks · Saved 21 December · Archived",
    );
  });

  it("say what they replace on a Cortex that has only the board it started with", () => {
    expect(starterMakesWay(1)).toMatch(/makes way for it, and Cortex's settings and automations are replaced/);
    expect(starterMakesWay(2)).toContain("makes way for them");
  });

  it("are offered by how many there are", () => {
    expect(foundWords(3, true).title).toBe("This repository already has 3 boards");
    expect(foundWords(1, true)).toEqual({
      title: "This repository already has 1 board",
      description: "Bring it back here? It is added as a board, as it was last saved.",
    });
    expect(foundWords(2, false).title).toBe("2 boards aren't here now");
  });
});

it("opens GitHub's page for a private repository", () => {
  expect(new URL(NEW_REPOSITORY_URL).searchParams.get("visibility")).toBe("private");
});

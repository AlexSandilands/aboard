import type { BucketStatus, DeployKeyCheck } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  backupProblem,
  bucketLines,
  connectOutcome,
  folderVerdict,
  hasBackup,
  keyVerdict,
  NEW_REPOSITORY_URL,
} from "./cloudBackup.logic";

const check = (over: Partial<DeployKeyCheck>): DeployKeyCheck => ({
  status: "ready",
  message: null,
  content: "empty",
  machines: [],
  public: false,
  ...over,
});
const machine = (folder: string, current = false) => ({
  folder,
  instanceId: folder,
  machineName: folder,
  current,
  lastCommitAt: null,
});

describe("keyVerdict", () => {
  it("says what to do about a key that can't push", () => {
    const of = (status: DeployKeyCheck["status"], message: string | null = null) =>
      keyVerdict(check({ status, message }));
    expect(of("key_missing")).toMatchObject({ ok: false, message: expect.stringContaining("deploy keys page") });
    expect(of("read_only")).toMatchObject({ ok: false, message: expect.stringContaining("Allow write access") });
    expect(of("not_found")).toMatchObject({ ok: false, message: expect.stringContaining("not for this repository") });
    expect(of("error", "ssh: timed out").message).toBe("ssh: timed out");
    expect(of("error", "").message).not.toBe("");
  });

  it("lets an empty repository and one with backups through, and nothing else", () => {
    expect(keyVerdict(check({})).ok).toBe(true);
    expect(keyVerdict(check({ content: "backup", machines: [machine("laptop")] })).ok).toBe(true);
    expect(keyVerdict(check({ content: "other" })).ok).toBe(false);
  });
});

describe("folderVerdict", () => {
  const shared = check({ content: "backup", machines: [machine("Laptop"), machine("cortex", true)] });

  it("refuses another board's folder, ignoring case, but not this board's own", () => {
    expect(folderVerdict(shared, "laptop")).toMatchObject({ ok: false, message: expect.stringContaining("Laptop/") });
    expect(folderVerdict(shared, "cortex").ok).toBe(true);
    expect(folderVerdict(shared, "").ok).toBe(false);
  });

  it("names the other boards' folders", () => {
    expect(folderVerdict(shared, "cortex").message).toBe("Other boards back up here too: Laptop/");
    expect(folderVerdict(check({}), "cortex").message).toBe("");
  });
});

describe("the bucket's lines", () => {
  const bucket = (images: Partial<BucketStatus["images"]>, error: string | null = null): BucketStatus => ({
    name: "boards",
    database: { lastCopiedAt: null, error },
    images: { copied: 0, waiting: 0, missing: 0, lastCopiedAt: null, error: null, ...images },
  });

  it("say what is left, and only that", () => {
    expect(bucketLines(bucket({ copied: 3 }))[1]!.text).toBe("Images: 3 copied");
    expect(bucketLines(bucket({ copied: 3, waiting: 1, missing: 2 }))[1]!.text).toBe(
      "Images: 3 copied · 1 image still to copy · 2 without a file on the server",
    );
  });

  it("carry each copy's own error", () => {
    expect(bucketLines(bucket({ error: "403" }, "stuck")).map((line) => line.error)).toEqual(["stuck", "403"]);
    expect(bucketLines(bucket({ error: "403" }, "403")).map((line) => line.error)).toEqual([null, "403"]);
    expect(bucketLines(bucket({}))[0]!.text).toContain("nothing copied yet");
  });
});

it("says what to do when GitHub turns the key away, and passes on anything else", () => {
  expect(backupProblem("git pull: git@github.com: Permission denied (publickey).")).toContain("Replace the key");
  expect(backupProblem("git push: ERROR: The key you are authenticating with has been marked as read only.")).toContain(
    "Allow write access",
  );
  expect(backupProblem("git pull timed out")).toBe("git pull timed out");
});

describe("connectOutcome", () => {
  const status = { running: false, lastRunAt: "2026-12-14T10:00:00Z", lastCommitAt: null, lastCommit: null };

  it("is good without an error, also when there was nothing to push", () => {
    const run = { ...status, lastPushAt: null, lastSuccessAt: status.lastRunAt, lastError: null };
    expect(connectOutcome(run, "kay/b")).toEqual({
      ok: true,
      tone: "success",
      message: "The board is backed up to kay/b.",
    });
  });

  it("says what went wrong", () => {
    const run = { ...status, lastPushAt: null, lastSuccessAt: null, lastError: "git push timed out" };
    expect(connectOutcome(run, "kay/b")).toMatchObject({
      ok: false,
      message: expect.stringContaining("git push timed out"),
    });
  });
});

it("warns only with neither backup", () => {
  expect(hasBackup({ bucket: null, repository: null, otherBoardsRepository: null })).toBe(false);
  const repository = { name: "a/b", url: "", keysUrl: "", keyReadable: true, public: null };
  expect(hasBackup({ bucket: null, repository, otherBoardsRepository: null })).toBe(true);
});

it("opens GitHub's page for a private repository", () => {
  expect(new URL(NEW_REPOSITORY_URL).searchParams.get("visibility")).toBe("private");
});

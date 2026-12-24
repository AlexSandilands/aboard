import { deployKeyFailure } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { isPublic } from "./githubKeys.ts";

const REPO = "kay/board-backup";

describe("what GitHub says", () => {
  it.each([
    ["git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.", "key_missing"],
    ["ERROR: The key you are authenticating with has been marked as read only.", "read_only"],
    ["ERROR: Repository not found.", "not_found"],
    ["ssh: Could not resolve hostname github.com: Name does not resolve", "error"],
    ["Host key verification failed.", "error"],
  ])("%s", (message, status) => expect(deployKeyFailure(message)).toBe(status));

  it("about a repository nobody signed in to", async () => {
    const answers = (status: number) => (() => Promise.resolve(new Response("", { status }))) as typeof fetch;
    expect(await isPublic(REPO, answers(200))).toBe(true);
    expect(await isPublic(REPO, answers(401))).toBe(false);
    expect(await isPublic(REPO, answers(503))).toBeNull();
    expect(await isPublic(REPO, () => Promise.reject(new Error("offline")))).toBeNull();
  });
});

import { describe, expect, it } from "vitest";
import { isPublic } from "./githubKeys.ts";

const REPO = "kay/board-backup";

describe("what GitHub says", () => {
  it("about a repository nobody signed in to", async () => {
    const answers = (status: number) => (() => Promise.resolve(new Response("", { status }))) as typeof fetch;
    expect(await isPublic(REPO, answers(200))).toBe(true);
    expect(await isPublic(REPO, answers(401))).toBe(false);
    expect(await isPublic(REPO, answers(503))).toBeNull();
    expect(await isPublic(REPO, () => Promise.reject(new Error("offline")))).toBeNull();
  });
});

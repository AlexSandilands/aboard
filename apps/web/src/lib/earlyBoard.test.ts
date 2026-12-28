import { BOARD_REVISION_HEADER } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

const page = async (earlyBoard?: Promise<Response>) => {
  vi.resetModules();
  vi.stubGlobal("window", { earlyBoard });
  return import("./earlyBoard");
};
const answer = (headers: Record<string, string> = {}, status = 200) =>
  Promise.resolve(Response.json({ tasks: [] }, { status, headers }));

describe("the board the page asked for before its script", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("is taken once, with the revision it was read at", async () => {
    const early = await page(answer({ [BOARD_REVISION_HEADER]: "a-3" }));
    expect(early.earlyBoardRevision()).toBeNull();
    expect(await early.takeEarlyBoard()).toEqual({ tasks: [] });
    expect(early.earlyBoardRevision()).toBe("a-3");
    expect(await early.takeEarlyBoard()).toBeNull();
  });

  it("matches no stream without a revision, so it is read again", async () => {
    const early = await page(answer());
    await early.takeEarlyBoard();
    expect(early.earlyBoardRevision()).toBe("");
  });

  it("is left to an ordinary request when there is none, it was refused or it never came", async () => {
    for (const asked of [undefined, answer({}, 401), Promise.reject(new Error("offline"))]) {
      const early = await page(asked);
      expect(await early.takeEarlyBoard()).toBeNull();
      expect(early.earlyBoardRevision()).toBeNull();
    }
  });
});

import { describe, expect, it } from "vitest";
import { createMoveFollower, followQuestion, type MoveFollowerDeps } from "./moveFollower.ts";
import type { ThisComputerQuestion } from "./thisComputer.ts";

const OLD = "https://engine.example.com";
const NEW = "https://board.example.com";
const OWN = "http://127.0.0.1:4319";

function setup(over: Partial<MoveFollowerDeps> & { answer?: boolean } = {}) {
  const asked: ThisComputerQuestion[] = [];
  const followed: string[] = [];
  let choosing = false;
  let release: (() => void) | null = null;
  const follower = createMoveFollower({
    canChoose: true,
    setup: () => "elsewhere",
    cortexUrl: () => OLD,
    ownServerProblem: () => null,
    choosing: () => choosing,
    ask: (question) => {
      asked.push(question);
      if (over.answer !== undefined) return Promise.resolve(over.answer);
      return new Promise<boolean>((resolve) => (release = () => resolve(true)));
    },
    // As main.ts's oneChoice.
    exclusively: async (work) => {
      if (choosing) return;
      choosing = true;
      try {
        await work();
      } finally {
        choosing = false;
      }
    },
    follow: (url) => {
      followed.push(url);
      return Promise.resolve(null);
    },
    ...over,
  });
  return { follower, asked, followed, release: () => release?.() };
}

describe("Switch this app to it", () => {
  it("asks in the app's own dialog, naming the new address, then switches to it", async () => {
    const { follower, asked, followed } = setup({ answer: true });
    expect(await follower.follow(`${NEW}/`)).toEqual({ outcome: "switched" });
    expect(asked).toEqual([followQuestion(OLD, NEW)]);
    expect(asked[0]?.message).toBe("Switch this app to board.example.com?");
    expect(asked[0]?.detail).toContain(NEW);
    expect(followed).toEqual([NEW]);
  });

  it("changes nothing when the user cancels, and can be asked again", async () => {
    const { follower, asked, followed } = setup({ answer: false });
    expect(await follower.follow(NEW)).toEqual({ outcome: "declined" });
    expect(await follower.follow(NEW)).toEqual({ outcome: "declined" });
    expect(asked).toHaveLength(2);
    expect(followed).toEqual([]);
  });

  it("says why when the address doesn't answer, or the switch breaks off", async () => {
    const silent = setup({ answer: true, follow: () => Promise.resolve("Nothing answered at the address.") });
    expect(await silent.follower.follow(NEW)).toEqual({
      outcome: "failed",
      error: "Nothing answered at the address.",
    });
    const broken = setup({ answer: true, follow: () => Promise.reject(new Error("no disk space")) });
    expect(await broken.follower.follow(NEW)).toEqual({ outcome: "failed", error: "no disk space" });
  });

  it("refuses, without asking, what isn't another server's address", async () => {
    const { follower, asked } = setup({ answer: true });
    const refused = [
      "file:///etc/passwd",
      "javascript:alert(1)",
      "http://board.example.com",
      `${NEW}/b/abc/`,
      "",
      42,
      OLD,
      OWN,
      // Another computer's own server, on the port it was given there.
      "http://localhost:4400",
    ];
    for (const address of refused) {
      const { outcome } = await follower.follow(address);
      expect({ address, outcome }).toEqual({ address, outcome: "failed" });
    }
    expect(asked).toEqual([]);
  });

  it("refuses, without asking, an address that would stop the server this computer runs, but goes to that server", async () => {
    const { follower, asked, followed } = setup({
      answer: true,
      ownServerProblem: (to) => (to === NEW ? null : "It would stop."),
    });
    expect(await follower.follow("https://other.example.com")).toEqual({ outcome: "failed", error: "It would stop." });
    expect(asked).toEqual([]);
    expect(await follower.follow(NEW)).toEqual({ outcome: "switched" });
    expect(followed).toEqual([NEW]);
  });

  it("shows one dialog, and switches once, however often it is clicked", async () => {
    const { follower, asked, followed, release } = setup();
    const first = follower.follow(NEW);
    await expect.poll(() => asked.length).toBe(1);
    expect(await follower.follow(NEW)).toMatchObject({ outcome: "failed", error: expect.stringMatching(/already/) });
    release();
    expect(await first).toEqual({ outcome: "switched" });
    expect(asked).toHaveLength(1);
    expect(followed).toEqual([NEW]);
  });

  it("isn't offered in a development shell, nor while the app runs the server itself", async () => {
    const dev = setup({ canChoose: false, answer: true });
    expect(dev.follower.offered()).toEqual({ canChoose: false, canFollow: false });
    // Leaving would stop the server before its owner finished the move, or could roll it back.
    const here = setup({ setup: () => "this-computer", answer: true });
    expect(here.follower.offered()).toEqual({ canChoose: true, canFollow: false });
    for (const { follower, asked } of [dev, here]) {
      expect(await follower.follow(NEW)).toMatchObject({ outcome: "failed" });
      expect(asked).toEqual([]);
    }
    expect(setup().follower.offered()).toEqual({ canChoose: true, canFollow: true });
  });
});

import { describe, expect, it } from "vitest";
import { createMoveFollower, type MoveFollowerDeps } from "./moveFollower.ts";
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
  it("changes nothing when the user cancels, and can be asked again", async () => {
    const { follower, asked, followed } = setup({ answer: false });
    expect(await follower.follow(NEW)).toEqual({ outcome: "declined" });
    expect(await follower.follow(NEW)).toEqual({ outcome: "declined" });
    expect(asked).toHaveLength(2);
    expect(followed).toEqual([]);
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
});

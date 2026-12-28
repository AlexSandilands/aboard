import { SERVER_MOVE_BACK_PATH, SERVER_MOVE_KEY_PATH, SERVER_MOVES_PATH } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { boardsServer, stopServers } from "../test/boards.ts";
import { TEST_SIGN_IN } from "../test/harness.ts";
import { ownFetch } from "../test/ownFetch.ts";

// The new Cortex's side of a server move answers anyone who has the code or the key (ADR 0043), so an address that
// keeps guessing is refused for a minute, as at sign-in.

afterEach(async () => {
  vi.useRealTimers();
  await stopServers();
});

/** What a move's id looks like, so the guard leaves the call to the key's check. */
const MOVE_ID = "0123456789abcdef";

/** Move back, asked of the Cortex a server left, with a return key. */
const BACK = { from: "https://new.example.com" };

/** A Cortex, and a program that asks it what a move's other Cortex would. */
async function cortex() {
  const { server } = await boardsServer({ role: "cortex", signIn: TEST_SIGN_IN });
  const post = async (path: string, body: unknown, key?: string) =>
    ownFetch(`${server.url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify(body),
    });
  return { post };
}

describe("guessing a server move's code or key", () => {
  it("refuses an address after ten wrong guesses, at every door of the move, for a minute", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { post } = await cortex();
    const trade = () => post(SERVER_MOVE_KEY_PATH, { code: "guess", secret: "guess" });
    for (let i = 0; i < 10; i++) expect((await trade()).status).toBe(400);
    const refused = await trade();
    expect(refused.status).toBe(429);
    expect(await refused.json()).toEqual({ error: "Too many tries. Wait a minute." });
    expect((await post(`${SERVER_MOVES_PATH}/${MOVE_ID}/parts`, {}, "guess")).status).toBe(429);
    expect((await post(SERVER_MOVE_BACK_PATH, BACK, "guess")).status).toBe(429);
    vi.setSystemTime(Date.now() + 61_000);
    expect((await trade()).status).toBe(400);
  });

  it("counts a wrong key to the move API and to Move back as guesses too", async () => {
    const { post } = await cortex();
    for (let i = 0; i < 5; i++)
      expect((await post(`${SERVER_MOVES_PATH}/${MOVE_ID}/parts`, {}, "guess")).status).toBe(401);
    for (let i = 0; i < 5; i++) expect((await post(SERVER_MOVE_BACK_PATH, BACK, "guess")).status).toBe(409);
    expect((await post(SERVER_MOVE_KEY_PATH, {})).status).toBe(429);
  });
});

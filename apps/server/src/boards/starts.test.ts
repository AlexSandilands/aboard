import { afterEach, describe, expect, it } from "vitest";
import { boardMcpUrl, boardUrlOf, type Config } from "../config.ts";
import type { SignInConfig } from "../signInConfig.ts";
import { boardsServer as startBoards, stopServers } from "../test/boards.ts";

/** `local` sign-in, as the Cortex on this computer has it: a page of its own needs no credential there (ADR 0041). */
const LOCAL_SIGN_IN: SignInConfig = {
  provider: { kind: "local" },
  ownerEmail: "",
  origin: null,
  cookieSecret: "a cookie secret that only tests use",
};
/** The boards of a Cortex on this computer, which its own pages reach as the owner. */
const boardsServer = (given: Partial<Config> = {}) => startBoards({ signIn: LOCAL_SIGN_IN, ...given });

// What a board starts stays on that board (docs/features/boards.md): its own runs get its address.

afterEach(stopServers);

describe("what a board starts", { timeout: 60_000 }, () => {
  it("gives each board's runs that board's own address", async () => {
    const s = await boardsServer();
    const personal = await s.add("Personal");
    for (const { id, ctx } of s.host.readable()) {
      expect(new URL(boardMcpUrl(ctx.config)).pathname).toBe(`/b/${id}/mcp`);
    }
    const second = s.host.readable().find((b) => b.id === personal.id)!;
    expect(new URL(boardUrlOf(second.ctx.config)).pathname).toBe(`/b/${personal.id}`);
  });
});

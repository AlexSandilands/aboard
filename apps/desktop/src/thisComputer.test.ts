import type { DesktopThisComputer } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  BOARD_HAS_NO_RUNNER,
  createThisComputer,
  joinQuestion,
  type RunnerBackend,
  type ThisComputerQuestion,
} from "./thisComputer.ts";

const CORTEX = "https://cortex.example.com";

const computerOf = (over: Partial<DesktopThisComputer> = {}): DesktopThisComputer => ({
  status: "ok",
  instanceId: "3f0c7c1e-5f43-4b8e-9d1a-2f4f7d1b9a10",
  name: "bridge",
  board: null,
  notConnected: null,
  error: null,
  ...over,
});

function setup(
  opts: {
    computer?: DesktopThisComputer;
    join?: { ok: true } | { ok: false; error: string };
    answer?: boolean;
    /** No runner: the app runs a board server of its own. */
    board?: boolean;
  } = {},
) {
  const joined: Array<[string, string]> = [];
  const asked: ThisComputerQuestion[] = [];
  let release: (() => void) | null = null;
  let current = opts.computer ?? computerOf();
  const backend: RunnerBackend = {
    read: () => Promise.resolve(current),
    join: (url, code) => {
      joined.push([url, code]);
      const result = opts.join ?? { ok: true };
      if (result.ok)
        current = { ...current, board: { name: "Cortex", instanceId: "8d7c2b6e-4a1f-4c3e-9b2d-1e0f9a8b7c6d" } };
      return Promise.resolve(result);
    },
  };
  const computer = createThisComputer({
    backend: () => (opts.board ? null : backend),
    cortexUrl: () => CORTEX,
    ask: (question) => {
      asked.push(question);
      if (opts.answer !== undefined) return Promise.resolve(opts.answer);
      return new Promise<boolean>((resolve) => (release = () => resolve(true)));
    },
  });
  return { computer, joined, asked, release: () => release?.() };
}

describe("Use this computer", () => {
  it("asks in the app's own dialog, naming the Cortex, and joins the runner to the app's address with the code", async () => {
    const { computer, joined, asked } = setup({ answer: true });
    const result = await computer.use(" K7P4-9QXM ");
    expect(result).toMatchObject({ outcome: "joined", computer: { board: { name: "Cortex" } } });
    expect(asked[0]?.message).toBe("Let cortex.example.com run tasks on this computer?");
    expect(asked[0]?.detail).toContain(CORTEX);
    expect(asked[0]?.detail).toContain("remove the machine on Cortex");
    expect(joined).toEqual([[CORTEX, "K7P4-9QXM"]]);
  });

  it("changes nothing when the user says no", async () => {
    const { computer, joined } = setup({ answer: false });
    expect(await computer.use("K7P4-9QXM")).toEqual({ outcome: "declined" });
    expect(joined).toEqual([]);
  });

  it("shows one dialog at a time to a page that asks by itself", async () => {
    const { computer, asked, release } = setup();
    const first = computer.use("K7P4-9QXM");
    await expect.poll(() => asked.length).toBe(1);
    expect(await computer.use("K7P4-9QXM")).toMatchObject({
      outcome: "failed",
      error: expect.stringMatching(/asking/),
    });
    release();
    expect(await first).toMatchObject({ outcome: "joined" });
    expect(asked).toHaveLength(1);
  });

  it("refuses, without asking, when the runner works for a board already", async () => {
    const computer = computerOf({ board: { name: "desk", instanceId: "8d7c2b6e-4a1f-4c3e-9b2d-1e0f9a8b7c6d" } });
    const { computer: use, asked } = setup({ computer, answer: true });
    expect(await use.use("K7P4-9QXM")).toMatchObject({ outcome: "failed", error: expect.stringContaining("desk") });
    expect(asked).toHaveLength(0);
  });

  it("says why when the runner refuses the code, or isn't running", async () => {
    const refused = setup({ join: { ok: false, error: "That code has expired." }, answer: true });
    expect(await refused.computer.use("K7P4-9QXM")).toEqual({ outcome: "failed", error: "That code has expired." });
    const off = setup({
      computer: computerOf({ status: "stopped", error: "The runner isn't running." }),
      answer: true,
    });
    expect(await off.computer.use("K7P4-9QXM")).toEqual({ outcome: "failed", error: "The runner isn't running." });
  });

  it("says a board server has no runner to use, without asking", async () => {
    const { computer, asked } = setup({ board: true, answer: true });
    expect(await computer.read()).toMatchObject({ status: "stopped", error: BOARD_HAS_NO_RUNNER });
    expect(await computer.use("K7P4-9QXM")).toEqual({ outcome: "failed", error: BOARD_HAS_NO_RUNNER });
    expect(asked).toHaveLength(0);
  });

  it("refuses what isn't a code before asking", async () => {
    const { computer, asked } = setup({ answer: true });
    expect(await computer.use("x".repeat(41))).toMatchObject({ outcome: "failed" });
    expect(await computer.use(42)).toMatchObject({ outcome: "failed" });
    expect(asked).toHaveLength(0);
  });

  it("names the runner in the question when it has a name", () => {
    const question = joinQuestion(CORTEX, computerOf());
    expect(question.detail).toContain("(bridge)");
    expect(question.confirm).toBe("Use this computer");
  });
});

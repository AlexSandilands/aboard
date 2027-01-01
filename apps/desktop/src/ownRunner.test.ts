import { CONNECTION_PATH, type OutwardStatus } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { createOwnRunner } from "./ownRunner.ts";

const RUNNER = "http://127.0.0.1:4318";
const CORTEX = "https://cortex.example.com";
const LOCAL_CORTEX = "http://127.0.0.1:4319";
const ID = "3f0c7c1e-5f43-4b8e-9d1a-2f4f7d1b9a10";

const status = (over: Partial<OutwardStatus> = {}): OutwardStatus => ({
  state: "off",
  url: null,
  credential: null,
  board: null,
  error: null,
  retryAt: null,
  since: null,
  ...over,
});
const board = (name: string) => ({ name, instanceId: "8d7c2b6e-4a1f-4c3e-9b2d-1e0f9a8b7c6d" });

type Ran = { code: number; output: string };

function setup(opts: { status?: OutwardStatus; url?: string | null; connect?: Ran | ((args: string[]) => Ran) } = {}) {
  const ran: string[][] = [];
  let current = opts.status ?? status();
  const runner = createOwnRunner({
    url: () => (opts.url === undefined ? RUNNER : opts.url),
    problem: () => "Port 4318 is in use.\n\nlog",
    fetch: (url) =>
      url === `${RUNNER}${CONNECTION_PATH}`
        ? Promise.resolve(new Response(JSON.stringify(current)))
        : Promise.reject(new Error(`unexpected ${url}`)),
    instanceId: () => ID,
    connect: async (args) => {
      ran.push(args);
      if (args[0] === "stop") current = status();
      if (typeof opts.connect === "function") return opts.connect(args);
      return opts.connect ?? { code: 0, output: "This machine connects to Cortex from now on, as bridge.\nConnected." };
    },
    ownCortexUrl: LOCAL_CORTEX,
  });
  return { runner, ran };
}

describe("this computer's runner beside a Cortex", () => {
  it("moves from this computer's own Cortex to the one chosen, but never from another Cortex elsewhere", async () => {
    const local = setup({ status: status({ state: "connected", board: board("Here"), url: LOCAL_CORTEX }) });
    expect(await local.runner.joinCortex(CORTEX, async () => "K7P4-9QXM")).toBeNull();
    expect(local.ran).toEqual([["stop"], [CORTEX, "K7P4-9QXM"]]);

    const other = setup({
      status: status({ state: "connected", board: board("Work"), url: "https://work.example.com" }),
    });
    expect(await other.runner.joinCortex(CORTEX, async () => "K7P4-9QXM")).toContain("runs tasks for Work");
    expect(other.ran).toEqual([]);
    // A tunnel to a Cortex elsewhere is on loopback too, but isn't this computer's own.
    const tunnel = setup({
      status: status({ state: "connected", board: board("Work"), url: "http://127.0.0.1:9000" }),
    });
    expect(await tunnel.runner.joinCortex(CORTEX, async () => "K7P4-9QXM")).toContain("runs tasks for Work");
    expect(tunnel.ran).toEqual([]);
  });

  it("leaves the Cortex the user moved away from, and only that one", async () => {
    const joined = setup({ status: status({ state: "connected", board: board("Work"), url: `${CORTEX}/` }) });
    expect(await joined.runner.leaveCortex(CORTEX)).toBeNull();
    expect(joined.ran).toEqual([["stop"]]);
    const other = setup({
      status: status({ state: "connected", board: board("Home"), url: "https://home.example.com" }),
    });
    expect(await other.runner.leaveCortex(CORTEX)).toBeNull();
    const free = setup();
    expect(await free.runner.leaveCortex(CORTEX)).toBeNull();
    expect([...other.ran, ...free.ran]).toEqual([]);
    // Not running (it crashed, or didn't start): its connection file still says where it would connect.
    const down = setup({
      url: null,
      connect: (args) =>
        args[0] === "status"
          ? { code: 1, output: `Board: Work at ${CORTEX}/\nRunner: not running here` }
          : { code: 0, output: "This machine no longer connects to Work." },
    });
    expect(await down.runner.leaveCortex(CORTEX)).toBeNull();
    expect(down.ran).toEqual([["status"], ["stop"]]);
    const downElsewhere = setup({ url: null, connect: { code: 1, output: "This machine connects to no board." } });
    expect(await downElsewhere.runner.leaveCortex(CORTEX)).toBeNull();
    expect(downElsewhere.ran).toEqual([["status"]]);
  });
});

import { CONNECTION_PATH, type OutwardStatus } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { createOwnRunner, triesJoiningAgain } from "./ownRunner.ts";
import { createThisComputer } from "./thisComputer.ts";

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
  it("says who it is and the Cortex it works for, or why it can't be asked", async () => {
    expect(await setup().runner.read()).toMatchObject({
      status: "ok",
      instanceId: ID,
      board: null,
      notConnected: null,
    });
    const waiting = status({ state: "waiting", board: board("Cortex"), url: CORTEX, error: "Refused." });
    expect(await setup({ status: waiting }).runner.read()).toMatchObject({
      board: { name: "Cortex" },
      notConnected: "Refused.",
    });
    expect(await setup({ url: null }).runner.read()).toMatchObject({
      status: "stopped",
      error: "This computer's runner isn't running: Port 4318 is in use.",
    });
  });

  it("works for the Cortex that was chosen only once it is connected to that very one", async () => {
    const works = (over: Partial<OutwardStatus>) => setup({ status: status(over) }).runner.worksFor(CORTEX);
    const joined = { state: "connected", board: board("Cortex"), url: `${CORTEX}/` } as const;
    expect(await works(joined)).toBe(true);
    // Connected, but to the one from before the choice, or to another that the app leaves alone.
    expect(await works({ ...joined, url: LOCAL_CORTEX })).toBe(false);
    expect(await works({ ...joined, url: "https://other.example.com" })).toBe(false);
    expect(await works({ ...joined, state: "waiting" })).toBe(false);
    expect(await works({})).toBe(false);
    expect(await setup({ url: null }).runner.worksFor(CORTEX)).toBe(false);
  });

  it("joins the Cortex the app shows with a code made there, once", async () => {
    const { runner, ran } = setup();
    expect(await runner.joinCortex(CORTEX, async () => "K7P4-9QXM")).toBeNull();
    expect(ran).toEqual([[CORTEX, "K7P4-9QXM"]]);
    const joined = setup({ status: status({ state: "connected", board: board("Cortex"), url: `${CORTEX}/` }) });
    expect(await joined.runner.joinCortex(CORTEX, async () => "unused")).toBeNull();
    expect(joined.ran).toEqual([]);
  });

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

  it("says when it works for a server other than this computer's own Cortex or the one being left", async () => {
    const at = (url: string) => setup({ status: status({ state: "connected", board: board("Work"), url }) }).runner;
    expect(await at("https://work.example.com/").worksElsewhere(null)).toBe("https://work.example.com/");
    // A tunnel on loopback isn't this computer's own Cortex either.
    expect(await at("http://127.0.0.1:9000").worksElsewhere(null)).toBe("http://127.0.0.1:9000");
    expect(await at(LOCAL_CORTEX).worksElsewhere(null)).toBeNull();
    expect(await at(`${CORTEX}/`).worksElsewhere(CORTEX)).toBeNull();
    expect(await setup().runner.worksElsewhere(null)).toBeNull();
    // Not running: its connection file says.
    const down = setup({ url: null, connect: { code: 1, output: "Board: Work at https://work.example.com/" } });
    expect(await down.runner.worksElsewhere(null)).toBe("https://work.example.com/");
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

  it("says why it didn't join: no code, or connect refused", async () => {
    const { runner } = setup();
    expect(
      await runner.joinCortex(CORTEX, async () => {
        throw new Error("it answered 403");
      }),
    ).toContain("it answered 403");
    const refused = setup({ connect: { code: 1, output: "Checking…\nThat code has expired." } });
    expect(await refused.runner.joinCortex(CORTEX, async () => "K7P4-9QXM")).toBe("That code has expired.");
  });

  it("is what Use this computer joins on a Cortex page, after the app's own question", async () => {
    const { runner, ran } = setup();
    const asked: string[] = [];
    const computer = createThisComputer({
      backend: runner,
      cortexUrl: () => CORTEX,
      ask: async (question) => {
        asked.push(question.detail);
        return true;
      },
    });
    expect(await computer.use("K7P4-9QXM")).toMatchObject({ outcome: "joined" });
    expect(ran).toEqual([[CORTEX, "K7P4-9QXM"]]);
    expect(asked[0]).toContain("remove the machine on Cortex");
  });
});

describe("trying again to join the Cortex the app shows", () => {
  it("goes on until it is allowed, also past a try that found no network or no runner", () => {
    expect(triesJoiningAgain("notAllowed", false)).toBe(true);
    for (const tried of ["notAllowed", "unreachable", "failed"] as const) {
      expect([tried, triesJoiningAgain(tried, true)]).toEqual([tried, true]);
    }
  });

  it("stops once it joined, tried to with a code, or is signed out, and repeats no failure while it waits for no yes", () => {
    for (const waiting of [true, false]) {
      expect(triesJoiningAgain("done", waiting)).toBe(false);
      expect(triesJoiningAgain("signedOut", waiting)).toBe(false);
    }
    expect(triesJoiningAgain("failed", false)).toBe(false);
  });
});

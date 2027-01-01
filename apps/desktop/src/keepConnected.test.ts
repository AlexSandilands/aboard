import type { CortexBusy, DesktopKeepConnected, KeepConnectedReply, ServicePart } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import type { HoldAnswer } from "./keepConnected.logic.ts";
import { createKeepConnected, type KeepConnectedDeps } from "./keepConnected.ts";

const LAUNCHER = "/opt/release/bin/server";

/** A computer whose server the app or the service runs, never both. `log` is what was done to them, in order. */
function computer(over: Partial<KeepConnectedDeps> = {}, part: ServicePart = "cortex") {
  const now = {
    part: part as ServicePart | null,
    serviceOn: false,
    /** Who runs the server, if anyone. */
    runs: "app" as "app" | "service" | null,
    /** What the app has: its own, the service's, or nothing. */
    app: "own" as "own" | "attached" | null,
    held: false,
    work: [] as HoldAnswer[],
    busy: [] as (CortexBusy | null)[],
    /** What Cortex says runs, itself or on this computer. */
    cortexWork: [] as number[],
    fails: {} as Record<string, string>,
    startFails: [] as (string | null)[],
    failures: [] as NonNullable<DesktopKeepConnected["failed"]>[],
    time: 0,
    log: [] as string[],
  };
  const reply = (args: string[]): KeepConnectedReply => {
    const why = now.fails[args[0]!];
    if (why) return { ok: false, why };
    if (args[0] === "fetch") return { ok: true, launcher: LAUNCHER };
    if (args[0] === "on" || args[0] === "resume") {
      if (now.runs === "app") throw new Error("two servers on one folder");
      now.serviceOn = true;
      now.runs = "service";
    }
    if (args[0] === "off") {
      now.serviceOn = false;
      now.runs = null;
    }
    return { ok: true };
  };
  const deps: KeepConnectedDeps = {
    offered: true,
    part: () => now.part,
    serviceOn: () => now.serviceOn,
    unavailable: () => null,
    untilLogout: false,
    lingerCommand: () => null,
    version: "1.2.3",
    ask: async () => {
      now.log.push("ask");
      return true;
    },
    async command(_part, args) {
      if (!args[0]!.startsWith("can-")) now.log.push(args.join(" "));
      return { output: `systemd said something\n${JSON.stringify(reply(args))}\n` };
    },
    async hold() {
      now.held = true;
      return now.work.shift() ?? { work: 0, agents: 0 };
    },
    cortexBusy: async () => ({ busy: now.busy.shift() ?? null, work: now.cortexWork.shift() ?? 0 }),
    async release() {
      now.held = false;
    },
    exclusively: (work) => work(),
    async stop() {
      now.log.push("stop");
      if (now.app === "own") now.runs = null;
      now.app = null;
    },
    async start() {
      now.log.push("start");
      const why = now.startFails.shift();
      if (why) return why;
      if (now.serviceOn) now.app = "attached";
      else {
        if (now.runs === "service") throw new Error("two servers on one folder");
        now.app = "own";
        now.runs = "app";
      }
      return null;
    },
    onFailed: (failure) => now.failures.push(failure),
    sleep: async (ms) => {
      now.time += ms;
      await new Promise((resolve) => setImmediate(resolve));
    },
    now: () => now.time,
    ...over,
  };
  return { now, keep: createKeepConnected(deps) };
}

describe("turning it on", () => {
  it("asks, downloads, and stops the app's server before the service starts", async () => {
    const { now, keep } = computer();
    await keep.set(true);
    expect(now.log).toEqual(["ask", "fetch 1.2.3", "stop", `on cortex ${LAUNCHER}`, "start"]);
    expect(now).toMatchObject({ serviceOn: true, runs: "service", app: "attached", held: false, failures: [] });
    expect(keep.read()).toMatchObject({ on: true, change: null, failed: null });
  });

  it("waits for the running work with new work held off, and says how much there is", async () => {
    const seen: unknown[] = [];
    const { now, keep } = computer({
      sleep: async () => void seen.push({ ...keep.read()!.change, held: now.held, runs: now.runs }),
    });
    now.work = [
      { work: 2, agents: 2 },
      { work: 1, agents: 0 },
      { work: 0, agents: 0 },
      // Something that was on its way as the hold began.
      { work: 1, agents: 1 },
    ];
    await keep.set(true);
    expect(seen.slice(0, 4)).toEqual([
      { to: true, stage: "waiting", work: 2, agents: 2, busy: null, held: true, runs: "app" },
      { to: true, stage: "waiting", work: 1, agents: 0, busy: null, held: true, runs: "app" },
      { to: true, stage: "waiting", work: 0, agents: 0, busy: null, held: true, runs: "app" },
      { to: true, stage: "waiting", work: 1, agents: 1, busy: null, held: true, runs: "app" },
    ]);
    expect(now).toMatchObject({ runs: "service", held: false });
  });

  it("waits for what Cortex itself is at, and again for what began as it waited its turn", async () => {
    const bringing = { why: "Boards are being brought in.", passes: true };
    const seen: unknown[] = [];
    let turns = 0;
    const { now, keep } = computer({
      sleep: async () => void seen.push([keep.read()!.change?.busy, keep.read()!.change?.work, now.runs]),
      exclusively: async (work) => {
        if (++turns === 1) now.busy = [bringing];
        await work();
        expect(now.runs).toBe(turns === 1 ? "app" : "service");
      },
    });
    // The first is asked before the download.
    now.busy = [null, bringing];
    now.cortexWork = [0, 0, 3];
    await keep.set(true);
    expect(seen.slice(0, 2)).toEqual([
      [bringing.why, 0, "app"],
      [null, 3, "app"],
    ]);
    expect(turns).toBe(2);
    expect(now.log.filter((line) => line === "stop")).toHaveLength(1);
  });

  it.each([true, false])(
    "is refused while the server moves, whether to: %s, with nothing held or stopped",
    async (to) => {
      const { now, keep } = computer();
      if (!to) await keep.set(true);
      now.log = [];
      const moving = { why: "The server is moving.", passes: false };
      now.busy = [moving];
      await keep.set(to);
      expect(keep.read()?.failed).toEqual({ to, why: "The server is moving.", stopped: false });
      expect(now).toMatchObject({ runs: to ? "app" : "service", held: false, log: to ? ["ask"] : [] });

      // One that began during the wait.
      now.busy = [null, moving];
      await keep.set(to);
      expect(keep.read()?.failed).toEqual({ to, why: "The server is moving.", stopped: false });
      expect(now).toMatchObject({ runs: to ? "app" : "service", held: false });
      expect(now.log).not.toContain("stop");
    },
  );
});

describe("a switch in which a step fails", () => {
  const SILENT = "It isn't answering.";
  const TAKEN = "The port is taken.";
  const STUCK = "systemd couldn't do it.";
  const AGAIN = "This computer's server didn't start again either:";
  interface Row {
    what: string;
    to: boolean;
    /** The commands that fail, and what each start of a server says: why it didn't, or null. */
    fails?: Record<string, string>;
    starts?: (string | null)[];
    /** Who runs the server at the end, and what the page says; null once it is switched. */
    runs: "app" | "service" | null;
    why: string | null;
    /** What ran before was never stopped. */
    untouched?: true;
  }
  const rows: Row[] = [
    { what: "on", to: true, runs: "service", why: null },
    { what: "on, but it can't be", to: true, fails: { "can-on": STUCK }, runs: "app", why: STUCK, untouched: true },
    { what: "on, without the download", to: true, fails: { fetch: STUCK }, runs: "app", why: STUCK, untouched: true },
    { what: "on, but the service doesn't start", to: true, fails: { on: SILENT }, runs: "app", why: SILENT },
    { what: "on, but the app can't use the service's", to: true, starts: [SILENT], runs: "app", why: SILENT },
    {
      what: "on, and neither the service nor the app's server starts",
      to: true,
      fails: { on: SILENT },
      starts: [`${TAKEN}\n\nits log`],
      runs: null,
      why: `${SILENT} ${AGAIN} ${TAKEN}`,
    },
    {
      what: "on, when the service can't be switched off again and then answers",
      to: true,
      fails: { off: STUCK },
      starts: [SILENT],
      runs: "service",
      why: null,
    },
    { what: "off", to: false, runs: "app", why: null },
    { what: "off, but the service can't be", to: false, fails: { off: STUCK }, runs: "service", why: STUCK },
    { what: "off, but the app's server doesn't start", to: false, starts: [TAKEN], runs: "service", why: TAKEN },
    {
      what: "off, and neither the app's server nor the service starts",
      to: false,
      fails: { resume: STUCK },
      starts: [TAKEN, SILENT],
      runs: null,
      why: `${TAKEN} ${STUCK} ${AGAIN} ${SILENT}`,
    },
  ];

  it("leaves one server running, the one from before unless it worked, and the page says why", async () => {
    for (const { what, to, fails = {}, starts = [], runs, why, untouched = false } of rows) {
      const { now, keep } = computer();
      if (!to) Object.assign(now, { serviceOn: true, runs: "service", app: "attached" });
      Object.assign(now, { fails, startFails: [...starts] });
      await keep.set(to);
      // The computer itself throws when a second server would start on its folder.
      const app = runs && (runs === "app" ? "own" : "attached");
      expect({ runs: now.runs, app: now.app, held: now.held }, `switched ${what}`).toEqual({ runs, app, held: false });
      const failed = why === null ? null : { to, why, stopped: runs === null };
      expect(keep.read(), `switched ${what}`).toMatchObject({ on: runs === "service", change: null, failed });
      expect(now.failures, `switched ${what}`).toEqual(failed ? [failed] : []);
      expect(!now.log.includes("stop"), `switched ${what}`).toBe(untouched);
    }
  });
});

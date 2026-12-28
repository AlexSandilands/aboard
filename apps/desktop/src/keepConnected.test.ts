import type { CortexBusy, DesktopKeepConnected, KeepConnectedReply, ServicePart } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import type { HoldAnswer } from "./keepConnected.logic.ts";
import { createKeepConnected, keepConnectedQuestion, type KeepConnectedDeps } from "./keepConnected.ts";

const LAUNCHER = "/opt/release/bin/server";
const BRINGING: CortexBusy = { why: "Boards are being brought in.", passes: true };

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
    failures: [] as (NonNullable<DesktopKeepConnected["failed"]> & { asked: boolean })[],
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
    onFailed: (failure, asked) => now.failures.push({ ...failure, asked }),
    sleep: async (ms) => {
      now.time += ms;
      await new Promise((resolve) => setImmediate(resolve));
    },
    now: () => now.time,
    ...over,
  };
  return { now, keep: createKeepConnected(deps) };
}

/** As `computer`, once it is on. */
function connected(over: Partial<KeepConnectedDeps> = {}) {
  const made = computer(over);
  Object.assign(made.now, { serviceOn: true, runs: "service", app: "attached" });
  return made;
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 5));

describe("turning it on", () => {
  it("asks, downloads, and stops the app's server before the service starts", async () => {
    const { now, keep } = computer();
    await keep.set(true);
    expect(now.log).toEqual(["ask", "fetch 1.2.3", "stop", `on cortex ${LAUNCHER}`, "start"]);
    expect(now).toMatchObject({ serviceOn: true, runs: "service", app: "attached", held: false, failures: [] });
    expect(keep.read()).toMatchObject({ on: true, change: null, failed: null });
  });

  it("runs the part this computer has", async () => {
    const { now, keep } = computer({}, "runner");
    await keep.set(true);
    expect(now.log).toContain(`on runner ${LAUNCHER}`);
    expect(keep.read()).toMatchObject({ on: true, cortexHere: false });
  });

  it("changes nothing when the user says no", async () => {
    const { now, keep } = computer({ ask: async () => false });
    await keep.set(true);
    expect(now.log).toEqual([]);
    expect(keep.read()).toMatchObject({ on: false, failed: null });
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

  it("waits for what Cortex itself is in the middle of, where it is here", async () => {
    const seen: unknown[] = [];
    const { now, keep } = computer({
      sleep: async () => void seen.push([keep.read()!.change?.busy, now.runs]),
    });
    const importing = { why: "A board is being imported.", passes: true };
    // The first is asked before the download.
    now.busy = [BRINGING, BRINGING, null, importing];
    await keep.set(true);
    expect(seen.slice(0, 3)).toEqual([
      ["Boards are being brought in.", "app"],
      [null, "app"],
      ["A board is being imported.", "app"],
    ]);
    expect(now.runs).toBe("service");

    // Where Cortex is elsewhere, this isn't the computer to ask.
    const elsewhere = computer({ cortexBusy: async () => Promise.reject(new Error("asked")) }, "runner");
    await elsewhere.keep.set(true);
    expect(elsewhere.now.runs).toBe("service");
  });

  it("waits for what Cortex runs by itself, which its runner doesn't know of", async () => {
    const seen: unknown[] = [];
    const { now, keep } = computer({
      sleep: async () => void seen.push([keep.read()!.change?.work, keep.read()!.change?.agents, now.runs]),
    });
    // The first is asked before the download; the runner counts one of these three too.
    now.cortexWork = [0, 3, 1];
    now.work = [{ work: 1, agents: 1 }];
    await keep.set(true);
    expect(seen.slice(0, 2)).toEqual([
      [3, 1, "app"],
      [1, 0, "app"],
    ]);
    expect(now.runs).toBe("service");
  });

  it("looks once more before anything stops, and waits again for what has begun since", async () => {
    let turns = 0;
    const { now, keep } = computer({
      exclusively: async (work) => {
        // A bring that began while it waited its turn.
        if (++turns === 1) now.busy = [BRINGING];
        await work();
        expect(now.runs).toBe(turns === 1 ? "app" : "service");
      },
    });
    await keep.set(true);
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

  it("goes back to the app's server when the service doesn't start", async () => {
    const { now, keep } = computer();
    now.fails.on = "It isn't answering.";
    await keep.set(true);
    expect(now).toMatchObject({ serviceOn: false, runs: "app", app: "own", held: false });
    expect(now.failures).toEqual([{ to: true, why: "It isn't answering.", stopped: false, asked: true }]);
    expect(keep.read()).toMatchObject({ on: false, change: null, failed: { to: true, why: "It isn't answering." } });
  });

  it("goes back to the app's server when it can't use the service's", async () => {
    const { now, keep } = computer();
    now.startFails = ["It didn't answer the app."];
    await keep.set(true);
    expect(now.log.slice(2)).toEqual(["stop", `on cortex ${LAUNCHER}`, "start", "off", "stop", "start"]);
    expect(now).toMatchObject({ serviceOn: false, runs: "app", app: "own" });
    expect(keep.read()?.failed?.why).toBe("It didn't answer the app.");
  });

  it("says so when the app's server doesn't start again either", async () => {
    const { now, keep } = computer();
    now.fails.on = "It isn't answering.";
    now.startFails = ["The port is taken.\n\nlog"];
    await keep.set(true);
    const why = "It isn't answering. This computer's server didn't start again either: The port is taken.";
    expect(keep.read()?.failed).toEqual({ to: true, why, stopped: true });
    expect(now.failures).toEqual([{ to: true, why, stopped: true, asked: true }]);
  });

  it("is on after all when the service can't be switched off again and then answers", async () => {
    const { now, keep } = computer();
    now.startFails = ["It didn't answer the app."];
    now.fails.off = "systemd couldn't stop it";
    await keep.set(true);
    expect(now).toMatchObject({ runs: "service", app: "attached", failures: [] });
    expect(keep.read()).toMatchObject({ on: true, failed: null });
  });

  it("leaves the app's server running when the download or the check before it fails", async () => {
    for (const stage of ["can-on", "fetch"]) {
      const { now, keep } = computer();
      now.fails[stage] = "No.";
      await keep.set(true);
      expect(now).toMatchObject({ runs: "app", app: "own", held: false });
      expect(now.log).not.toContain("stop");
      expect(keep.read()?.failed).toEqual({ to: true, why: "No.", stopped: false });
    }
  });

  it("fails when the runner never says what it works on, and leaves it be", async () => {
    const { now, keep } = computer({ hold: async () => Promise.reject(new Error("timed out")) });
    await keep.set(true);
    expect(now.log).not.toContain("stop");
    expect(keep.read()?.failed?.why).toContain("timed out");
  });

  it("says what a crashed command printed last", async () => {
    const { keep } = computer({ command: async () => ({ output: "Error: disk full" }) });
    await keep.set(true);
    expect(keep.read()?.failed?.why).toBe("Error: disk full");
  });

  it("is made once, whatever the page sends meanwhile", async () => {
    const { now, keep } = computer();
    await Promise.all([keep.set(true), keep.set(true), keep.set(true)]);
    expect(now.log.filter((line) => line === "ask")).toHaveLength(1);
    await keep.set(true);
    expect(now.log.filter((line) => line === "ask")).toHaveLength(1);
  });
});

describe("turning it off", () => {
  it("starts the app's server only once the service is gone, without asking", async () => {
    const { now, keep } = connected();
    await keep.set(false);
    expect(now.log).toEqual(["stop", "off", "start"]);
    expect(now).toMatchObject({ serviceOn: false, runs: "app", app: "own", held: false });
  });

  it("goes back to the service when it can't be switched off", async () => {
    const { now, keep } = connected();
    now.fails.off = "systemd couldn't stop it";
    await keep.set(false);
    expect(now).toMatchObject({ serviceOn: true, runs: "service", app: "attached" });
    expect(keep.read()).toMatchObject({ on: true, failed: { to: false, why: "systemd couldn't stop it" } });
  });

  it("goes back to the service when the app's server doesn't start", async () => {
    const { now, keep } = connected();
    now.startFails = ["The port is taken."];
    await keep.set(false);
    expect(now.log).toEqual(["stop", "off", "start", "resume cortex", "start"]);
    expect(now).toMatchObject({ serviceOn: true, runs: "service", app: "attached" });
    expect(keep.read()?.failed).toEqual({ to: false, why: "The port is taken.", stopped: false });
  });

  it("says so when the service doesn't come back either", async () => {
    const { now, keep } = connected();
    now.startFails = ["The port is taken.", "The service didn't start."];
    now.fails.resume = "systemd couldn't start it";
    await keep.set(false);
    expect(keep.read()?.failed).toEqual({
      to: false,
      why:
        "The port is taken. systemd couldn't start it. This computer's server didn't start again either: " +
        "The service didn't start.",
      stopped: true,
    });
  });

  it.each([
    ["tooOld", "earlier version"],
    ["updating", "being updated"],
  ] as const)("is refused by a service that is %s", async (answer, why) => {
    const { now, keep } = connected({ hold: async () => answer });
    await keep.set(false);
    expect(now).toMatchObject({ runs: "service", held: false });
    expect(now.log).not.toContain("stop");
    expect(keep.read()?.failed?.why).toContain(why);
  });

  it("goes on when no server answers: nothing runs then", async () => {
    const { now, keep } = connected({ hold: async () => "gone" });
    await keep.set(false);
    expect(now.runs).toBe("app");
  });

  it("goes back and forth", async () => {
    const { now, keep } = computer();
    for (const on of [true, false, true]) {
      await keep.set(on);
      expect(now.runs).toBe(on ? "service" : "app");
      expect(keep.read()?.on).toBe(on);
    }
    expect(now.failures).toEqual([]);
  });
});

describe("taking it back", () => {
  it("ends the download, or the wait, with everything as it was", async () => {
    const download = computer({
      command: (_part, args, signal) =>
        args[0] === "fetch"
          ? new Promise((resolve) => signal!.addEventListener("abort", () => resolve({ output: "ended" })))
          : Promise.resolve({ output: '{"ok":true}' }),
    });
    const downloading = download.keep.set(true);
    await settled();
    expect(download.keep.read()?.change?.stage).toBe("downloading");
    download.keep.cancel("user");
    await downloading;
    expect(download.keep.read()).toMatchObject({ on: false, change: null, failed: null });

    const wait = computer({ hold: async () => ({ work: 1, agents: 1 }) });
    const waiting = wait.keep.set(true);
    await settled();
    wait.keep.cancel("app");
    await waiting;
    expect(wait.now).toMatchObject({ runs: "app", app: "own", held: false, failures: [] });
    expect(wait.now.log).not.toContain("stop");
  });

  it("does nothing once servers stop and start", async () => {
    let keep: ReturnType<typeof createKeepConnected>;
    const made = computer({
      stop: async () => {
        expect(keep.read()?.change?.stage).toBe("switching");
        keep.cancel("user");
        Object.assign(made.now, { runs: null, app: null });
      },
    });
    keep = made.keep;
    await keep.set(true);
    expect(made.now.runs).toBe("service");
  });

  it("gives up when where the server runs changed while it waited its turn", async () => {
    const { now, keep } = computer({
      exclusively: async (work) => {
        now.part = "runner";
        await work();
      },
    });
    await keep.set(true);
    expect(now.log).not.toContain("stop");
    expect(now.failures).toEqual([]);
  });
});

describe("the first run's choice", () => {
  it("is carried out without asking again, and its failure is told as nobody watches", async () => {
    const { now, keep } = computer();
    expect(await keep.turnOn()).toBe("on");
    expect(now.log).not.toContain("ask");
    const failing = computer();
    failing.now.fails.fetch = "No network.";
    expect(await failing.keep.turnOn()).toBe("failed");
    expect(failing.now.failures).toEqual([{ to: true, why: "No network.", stopped: false, asked: false }]);
  });

  it("tells the user's own cancel from the app's", async () => {
    for (const [by, outcome] of [
      ["user", "cancelled"],
      ["app", "interrupted"],
    ] as const) {
      const { keep } = computer({ hold: async () => ({ work: 1, agents: 1 }) });
      const turning = keep.turnOn();
      await settled();
      keep.cancel(by);
      expect(await turning).toBe(outcome);
    }
  });

  it("is done already where the service runs it", async () => {
    const { now, keep } = connected();
    expect(await keep.turnOn()).toBe("on");
    expect(now.log).toEqual([]);
  });
});

describe("what the page is told", () => {
  it("is nothing where it isn't offered, or before the first run's choice", async () => {
    expect(computer({ offered: false }).keep.read()).toBeNull();
    const { now, keep } = computer();
    now.part = null;
    expect(keep.read()).toBeNull();
    await keep.set(true);
    expect(now.log).toEqual([]);
  });

  it("says why it can't be switched, and looks again later", async () => {
    const { now, keep } = computer();
    now.fails["can-on"] = "Another service is in the way.";
    keep.read();
    await settled();
    expect(keep.read()?.refusal).toBe("Another service is in the way.");
    now.fails = {};
    now.time += 60_000;
    keep.read();
    await settled();
    expect(keep.read()?.refusal).toBeNull();
  });

  it("doesn't switch while the app says it can't", async () => {
    const { now, keep } = computer({ unavailable: () => "The app is being updated." });
    expect(keep.read()?.refusal).toBe("The app is being updated.");
    await keep.set(true);
    expect(await keep.turnOn()).toBe("interrupted");
    expect(now.log).toEqual([]);
  });

  it("has the command that lets it go on after a logout only while it is on", () => {
    const lingerCommand = () => "sudo loginctl enable-linger me";
    expect(computer({ lingerCommand }).keep.read()?.lingerCommand).toBeNull();
    expect(connected({ lingerCommand }).keep.read()?.lingerCommand).toBe("sudo loginctl enable-linger me");
  });
});

it("asks in words of what this computer runs", () => {
  expect(keepConnectedQuestion("cortex").detail).toContain("every device");
  expect(keepConnectedQuestion("runner").detail).not.toContain("every device");
});

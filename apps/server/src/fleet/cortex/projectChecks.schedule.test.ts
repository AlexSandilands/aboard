import {
  heldForUpdateReason,
  withLastVerify,
  type Machine,
  type MachineCheckout,
  type Project,
  type ProjectCheck,
} from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EventBus } from "../../bus.ts";
import type { Services } from "../../services/types.ts";
import type { ChecklistGenerator } from "../../integrations/projectChecklist.ts";
import type { FleetIntegration } from "./index.ts";
import { createProjectChecks } from "./projectChecks.ts";
import type { RemoteWork } from "./remoteWork.ts";

// When the board runs a project's checks (docs/features/fleet.md#a-projects-checklist): every 10 minutes on
// each machine it is set up on, again when asked while a run is going, on Check now, and an agent's proposal the first
// time a project is set up anywhere. The machine's side is faked: what matters here is when a run is sent.

const check = (id: string, accepted = true): ProjectCheck => ({
  id,
  label: id,
  program: "node",
  args: ["--version"],
  expect: { exitCode: 0, stdoutMatches: null, minVersion: null },
  fix: null,
  accepted,
});

/** Set to have the board forget the machine, as removing it does. */
const removed = { yes: false };
/** Set to have the board's database closed, as a board stopping does. */
const closed = { yes: false };
/** Set to have the machine start nothing until Cortex has updated itself. */
const held = { yes: false };
function setup() {
  removed.yes = false;
  closed.yes = false;
  held.yes = false;
  const clock = { now: 0 };
  const project = {
    id: "p",
    title: "App",
    workspaceRoot: null,
    checklist: { enabled: true, checks: [check("a")], generatedAt: null, fingerprint: null },
  } as unknown as Project;
  const machine = { id: "m", name: "engine", connection: "connected" } as Machine;
  const checkout: MachineCheckout = { projectId: "p", title: "App", path: "~/app", state: "ready" };
  const services = {
    projects: {
      list: () => {
        if (closed.yes) throw new Error("database is not open");
        return [project];
      },
      get: () => project,
    },
    fleet: {
      get: () => {
        if (removed.yes) throw new Error("Machine not found");
        return machine;
      },
      heldForUpdate: () => held.yes,
    },
  } as unknown as Services;
  const fleet = {
    list: () => ({ machines: [machine] }),
    can: () => true,
    checkouts: () => [checkout],
    clonesProjects: () => false,
  } as unknown as Pick<FleetIntegration, "list" | "can" | "checkouts" | "clonesProjects">;
  const sent: string[][] = [];
  const gate = { open: Promise.resolve(), release: () => {} };
  const hold = () => {
    gate.open = new Promise<void>((resolve) => (gate.release = resolve));
  };
  const work = {
    taskless: async (_m: string, _t: unknown, _s: unknown, args: { checks: Array<{ id: string }> }) => {
      if (held.yes) throw new Error("engine starts nothing new");
      sent.push(args.checks.map((c) => c.id));
      await gate.open;
      return {
        results: args.checks.map((c) => ({
          id: c.id,
          found: true,
          exitCode: 0,
          timedOut: false,
          stdout: "v24.1.0",
          output: "",
        })),
        fingerprint: null,
      };
    },
  } as unknown as Pick<RemoteWork, "taskless">;
  const generator = {
    state: () => ({ state: "idle", machine: null, error: null, dropped: 0, capped: 0 }),
    start: vi.fn<(projectId: string, prefer?: string | null) => void>(),
    idle: () => Promise.resolve(),
  } satisfies ChecklistGenerator;
  const checks = createProjectChecks({
    services: () => services,
    fleet,
    work,
    generator,
    bus: { publish: () => {} } as unknown as EventBus,
    now: () => clock.now,
    log: { warn: () => {} },
  });
  return { clock, project, machine, checkout, fleet, sent, hold, gate, generator, checks };
}

const minutes = (n: number) => n * 60_000;

describe("the board running a project's checks", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("runs them on each set-up machine at start, then every 10 minutes, never twice at once", async () => {
    const { clock, sent, hold, gate, checks } = setup();
    checks.start();
    await checks.idle();
    expect(sent).toEqual([["a"]]);

    clock.now = minutes(5);
    await vi.advanceTimersByTimeAsync(minutes(5));
    expect(sent).toHaveLength(1);

    hold();
    clock.now = minutes(10);
    await vi.advanceTimersByTimeAsync(minutes(5));
    expect(sent).toHaveLength(2);
    // Still going ten minutes on: the tick doesn't start another beside it.
    clock.now = minutes(25);
    await vi.advanceTimersByTimeAsync(minutes(15));
    expect(sent).toHaveLength(2);
    gate.release();
    await checks.idle();
    checks.stop();
  });

  it("doesn't run them on a machine that isn't connected, or where the folder isn't ready", async () => {
    const { machine, checkout, sent, checks } = setup();
    machine.connection = "unreachable";
    expect(checks.runNow("p")).toEqual([{ machineId: "m", name: "engine", why: "it isn't connected" }]);
    machine.connection = "connected";
    checkout.state = "missing";
    checks.runOn("m");
    expect(checks.runNow("p")).toEqual([]);
    await checks.idle();
    expect(sent).toEqual([]);
  });

  it("says where a run started, and starts none for a list that has nothing to run", async () => {
    const { project, sent, checks } = setup();
    expect(checks.runNow("p")).toEqual([{ machineId: "m", name: "engine", why: null }]);
    await checks.idle();
    project.checklist = { ...project.checklist!, checks: [check("a", false)] };
    expect(checks.runNow("p")).toEqual([]);
    expect(sent).toHaveLength(1);
  });

  it("runs again with the checklist as it is now when it is saved while a run is going", async () => {
    const { project, sent, hold, gate, checks } = setup();
    hold();
    checks.runNow("p");
    // The user accepts a second check while the first run is still on the machine.
    project.checklist = { ...project.checklist!, checks: [check("a"), check("b")] };
    checks.runNow("p");
    expect(sent).toEqual([["a"]]);
    gate.release();
    await vi.waitFor(() => expect(sent).toEqual([["a"], ["a", "b"]]));
    await checks.idle();
    expect(checks.forMachine("m", "p")?.rows.map((r) => [r.id, r.state])).toEqual([
      ["a", "ok"],
      ["b", "ok"],
    ]);
  });

  it("waits by itself on a machine Cortex's update holds back, and says why when asked", async () => {
    const { clock, sent, checks } = setup();
    held.yes = true;
    checks.start();
    checks.checkoutSet("m", "p");
    await checks.idle();
    expect(checks.forMachine("m", "p")).toMatchObject({ error: null, checkedAt: null });
    held.yes = false;
    clock.now = minutes(1);
    await vi.advanceTimersByTimeAsync(minutes(1));
    await checks.idle();
    expect(sent).toEqual([["a"]]);

    held.yes = true;
    expect(checks.runNow("p")).toEqual([{ machineId: "m", name: "engine", why: heldForUpdateReason("engine") }]);
    // At once: no run is going there that would first have to be refused.
    expect(checks.forMachine("m", "p")).toMatchObject({
      running: false,
      error: expect.stringContaining("engine starts nothing new"),
    });
    await checks.idle();
    expect(sent).toHaveLength(1);
    held.yes = false;
    expect(checks.runNow("p")).toMatchObject([{ why: null }]);
    await checks.idle();
    expect(checks.forMachine("m", "p")).toMatchObject({ error: null });
    checks.stop();
  });

  it("starts none on a machine that hasn't said what it can do, or can't run them", async () => {
    const { fleet, sent, checks } = setup();
    fleet.can = () => null;
    expect(checks.runNow("p")).toMatchObject([{ why: expect.stringContaining("hasn't said yet what it can do") }]);
    expect(checks.forMachine("m", "p")).toMatchObject({
      running: false,
      error: expect.stringContaining("hasn't said yet what it can do"),
    });
    fleet.can = () => false;
    expect(checks.runNow("p")).toMatchObject([{ why: expect.stringContaining("too old to run them") }]);
    await checks.idle();
    expect(sent).toEqual([]);
  });

  it("runs every project's checks on a machine for its card's Check now", async () => {
    const { clock, sent, checks } = setup();
    checks.runNow("p");
    await checks.idle();
    // Well inside the 10 minutes: Check now doesn't wait for the schedule.
    clock.now = minutes(1);
    checks.runOn("m");
    await checks.idle();
    expect(sent).toEqual([["a"], ["a"]]);
  });

  it("has an agent propose a checklist the first time the project is set up, and runs the checks there", async () => {
    const { project, sent, generator, checks } = setup();
    checks.checkoutSet("m", "p");
    await checks.idle();
    expect(generator.start).not.toHaveBeenCalled();
    expect(sent).toEqual([["a"]]);

    project.checklist = null;
    checks.checkoutSet("m", "p");
    // On the machine just set up, whose checkout the agent reads.
    expect(generator.start).toHaveBeenCalledWith("p", "m");
  });

  it("still proposes one when a base merge's verify run is all the project's checklist holds", async () => {
    const { project, generator, checks } = setup();
    project.checklist = withLastVerify(null, {
      at: "2026-01-05T12:00:00.000Z",
      machine: { machineId: "m", name: "engine" },
      branch: "feat/x",
      pr: 7,
      run: { declared: false },
    });
    checks.checkoutSet("m", "p");
    await checks.idle();
    expect(generator.start).toHaveBeenCalledWith("p", "m");
  });
});

describe("a machine removed while its checks run", () => {
  it("leaves the run waiting behind them to end quietly, rejecting nobody's promise", async () => {
    const { checks, hold, gate } = setup();
    hold();
    const seen: string[] = [];
    const on = (e: unknown) => seen.push(String(e));
    const before = process.listeners("unhandledRejection");
    process.removeAllListeners("unhandledRejection");
    process.on("unhandledRejection", on);
    try {
      checks.runNow("p");
      checks.runNow("p");
      removed.yes = true;
      gate.release();
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      process.off("unhandledRejection", on);
      for (const listener of before) process.on("unhandledRejection", listener);
    }
    expect(seen).toEqual([]);
  });

  it("leaves the run waiting behind them to end quietly when the board closes meanwhile", async () => {
    const { checks, hold, gate } = setup();
    hold();
    const seen: string[] = [];
    const on = (e: unknown) => seen.push(String(e));
    const before = process.listeners("unhandledRejection");
    process.removeAllListeners("unhandledRejection");
    process.on("unhandledRejection", on);
    try {
      checks.runNow("p");
      checks.runNow("p");
      closed.yes = true;
      gate.release();
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      process.off("unhandledRejection", on);
      for (const listener of before) process.on("unhandledRejection", listener);
    }
    expect(seen).toEqual([]);
  });
});

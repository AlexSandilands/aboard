import {
  CustomAction,
  customAutomationKey,
  FENCE_COUNT_MAX,
  FENCE_LIMIT,
  SAIL_START_PLANNED,
  type CustomTrigger,
} from "@repo/contracts";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRepos } from "../../db/repos/index.ts";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { createTestHarness } from "../../test/harness.ts";
import { asRequester } from "../../services/requester.ts";
import { asOwner } from "../../test/signIn.ts";
import type { Runner, RunnerRequest } from "../../sail/types.ts";
import type { ShellRequest } from "../../integrations/shellCommand.ts";
import { pickFor } from "./picking.ts";
import { handOverAtStart } from "./startOn.ts";
import { SERVER_WAIT } from "../../test/timeouts.ts";

// The fence on dispatch to a machine (fleet.md#the-dispatch-fence): a start on its way to a machine is asked again,
// right before each POST and each retry, whether it is still wanted, approved and held where it was sent; Stop and a
// give-up end it on both sides, however far it got.

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.useRealTimers();
});

type Pair = Awaited<ReturnType<typeof createBoardAndRunner>>;

const COPIED = { title: "App", remote: "github.com/acme/app", remoteUrl: "https://github.com/acme/app" };
const PLAN = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
const HOURLY: CustomTrigger = { kind: "schedule", schedule: { kind: "hourly", everyHours: 1 } };
const ON_PLANNED: CustomTrigger = { kind: "status_change", to: "planned", from: null };
const AGENT = CustomAction.parse({ kind: "agent", prompt: "Look around" });
const BOTH = [
  { id: "claude-code", enabled: true, cliPath: null },
  { id: "codex", enabled: true, cliPath: null },
] as const;

const gate = () => {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => (open = resolve));
  return { promise, open };
};

const overridesFor = (
  agents: RunnerRequest[],
  commands: ShellRequest[] = [],
  start: Runner["start"] | null = null,
) => ({
  runShell: (request: ShellRequest) => {
    commands.push(request);
    return Promise.resolve({ exitCode: 0, output: "ran", timedOut: false });
  },
  runnerHost: {
    logins: {
      find: (command: string) => `/usr/bin/${command}`,
      run: () => Promise.resolve({ code: 0, stdout: '{"loggedIn":true}', stderr: "" }),
    },
  },
  sailRunner: {
    start(request, update) {
      agents.push(request);
      if (start) return start(request, update);
      return Promise.resolve({ runner: "headless", result: "Done", output: { summary: "Looked", handover: "None" } });
    },
  } satisfies Runner,
});

async function setup(opts: { start?: Runner["start"]; dbPath?: string } = {}) {
  const agents: RunnerRequest[] = [];
  const commands: ShellRequest[] = [];
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-05T10:05:00.000Z"));
  const pair = await createBoardAndRunner({
    boardRole: "cortex",
    runner: overridesFor(agents, commands, opts.start ?? null),
    ...(opts.dbPath ? { boardDbPath: opts.dbPath } : {}),
  });
  stops.push(pair.stop);
  const { board, machine, clock, setUpFor } = pair;
  clock.now = new Date();
  const project = board.services.projects.create({ title: "App", repository: "github.com/acme/app" });
  await setUpFor({ id: project.id, ...COPIED });
  await board.integrations.fleet.check(machine.id);
  board.services.settings.update({ providers: [{ id: "claude-code", enabled: true, cliPath: null }] });
  asOwner(() => board.services.projects.update(project.id, { runOn: machine.id }));
  const automation = (name: string, trigger: CustomTrigger, action: CustomAction = AGENT) => {
    const made = asOwner(() =>
      board.services.customAutomations.create({
        name,
        trigger,
        filters: { labels: [], excludeLabels: [] },
        action,
      } as never),
    );
    const key = customAutomationKey(made.id);
    asOwner(() => board.services.sail.setScope("board", null, key, { mode: "on" }));
    return key;
  };
  const later = (minutes: number) => {
    clock.now = new Date(clock.now.getTime() + minutes * 60_000);
    vi.setSystemTime(Date.now() + minutes * 60_000);
  };
  /** A planned task, approved by its owner. */
  const task = (title: string) => {
    const made = asOwner(() => board.services.tasks.create({ projectId: project.id, title, plan: PLAN }));
    asOwner(() => board.services.tasks.move(made.id, { status: "planned" }, "user"));
    asOwner(() => board.services.approvals.approve(made.id, board.services.tasks.summary(made.id).gate?.version ?? ""));
    return made;
  };
  /** A held, Sail-flagged planned task with Start planned on, ready for its next pass. */
  const sailTask = async () => {
    asOwner(() => board.services.sail.setScope("board", null, SAIL_START_PLANNED, { mode: "on" }));
    later(1);
    const made = task("Build it");
    asOwner(() => board.services.tasks.update(made.id, { sail: true }, "user"));
    await asOwner(() => board.integrations.fleetSync.handOver(made.id, machine.id, "user"));
    await pair.sync();
    return made;
  };
  /** Holds the machine's answer to the settings it is sent until `open`, with a change to send. */
  const holdSettings = () => {
    board.services.settings.update({ providers: [...BOTH] });
    const held = gate();
    const state = { waiting: false };
    pair.net.answering = async (path) => {
      if (path === "/fleet/settings") {
        state.waiting = true;
        await held.promise;
      }
    };
    return { state, open: held.open };
  };
  const setUpOn = async (other: Awaited<ReturnType<Pair["addRunner"]>>) => {
    const root = mkdtempSync(join(tmpdir(), "dispatch-fence-"));
    stops.push(() => rmSync(root, { recursive: true, force: true }));
    other.app.services.workingCopies.adoptProject({ id: project.id, ...COPIED }, root);
    await other.app.services.workingCopies.setCheckout({ id: project.id, ...COPIED }, root);
    await board.integrations.fleet.check(other.machine.id);
  };
  /** Holds the machine's next answer to `path` (its descriptor: the check that it is still the machine) until `open`. */
  const holdNext = (path: string) => {
    const held = gate();
    const state = { waiting: false };
    pair.net.answering = async (asked) => {
      if (asked === path && !state.waiting) {
        state.waiting = true;
        await held.promise;
      }
    };
    return { state, open: held.open };
  };
  /**
   * Stops the task while its start waits on `held`, which goes on once the machine has the stop, as it would anyway:
   * held until the stop ends, the machine's stop would wait on that start and Cortex on the machine, for 10s.
   */
  const stopWhileHeld = async (taskId: string, held: { open: () => void }) => {
    const before = pair.net.sent.length;
    const stopping = board.integrations.stopTask(taskId, "requested");
    await vi.waitFor(
      () =>
        expect(pair.net.sent.slice(before).map((sent) => sent.path)).toContainEqual(expect.stringMatching(/\/stop$/)),
      SERVER_WAIT,
    );
    held.open();
    await stopping;
  };
  return {
    ...pair,
    agents,
    commands,
    project,
    automation,
    later,
    task,
    sailTask,
    holdSettings,
    holdNext,
    setUpOn,
    stopWhileHeld,
  };
}

describe("a start on its way to a machine", () => {
  it("is asked again whether its task is approved before it is sent", async () => {
    const { board, agents, sailTask, holdSettings } = await setup();
    const made = await sailTask();
    const settings = holdSettings();
    const going = board.integrations.sailSettled();
    try {
      await vi.waitFor(() => expect(settings.state.waiting).toBe(true), SERVER_WAIT);
      asRequester({ kind: "client", id: "non-owner", name: "agent" }, () =>
        board.services.tasks.update(made.id, { description: "Changed before start" }, "agent"),
      );
      expect(board.services.tasks.summary(made.id).gate?.needed).toBe(true);
    } finally {
      settings.open();
      await going;
    }
    expect(agents).toHaveLength(0);
    // Its entry into Planned is given back: approved again, it starts without leaving Planned.
    asOwner(() => board.services.approvals.approve(made.id, board.services.tasks.summary(made.id).gate?.version ?? ""));
    await board.integrations.sailSettled();
    expect(agents).toHaveLength(1);
  });

  it("starts as it is now when it changed and was approved again while its start waited", async () => {
    const { board, agents, sailTask, holdSettings } = await setup();
    const made = await sailTask();
    const settings = holdSettings();
    const going = board.integrations.sailSettled();
    try {
      await vi.waitFor(() => expect(settings.state.waiting).toBe(true), SERVER_WAIT);
      asRequester({ kind: "client", id: "non-owner", name: "agent" }, () =>
        board.services.tasks.update(made.id, { title: "Build it another way" }, "agent"),
      );
      asOwner(() =>
        board.services.approvals.approve(made.id, board.services.tasks.summary(made.id).gate?.version ?? ""),
      );
    } finally {
      settings.open();
      await going;
    }
    await board.integrations.sailSettled();
    // The start that set out before the change ended, and a new one carries the task as it was approved.
    const runs = board.services.sail.runsForTask(made.id, 10);
    expect(runs.some((run) => run.summary.includes("changed since this start set out"))).toBe(true);
    expect(agents).toHaveLength(1);
    expect(agents[0]!.carriedTask?.title).toBe("Build it another way");
  });

  it.each([
    { name: "its plan changed", change: { planContext: "Another way" }, restore: null },
    { name: "Sail was turned off for it", change: { sail: false }, restore: { sail: true } },
  ])("isn't tried again for the same entry once it was reassigned, though $name too", async ({ change, restore }) => {
    const { board, agents, sailTask, holdSettings, addRunner, setUpOn } = await setup();
    const elsewhere: RunnerRequest[] = [];
    const other = await addRunner("laptop", { integrations: overridesFor(elsewhere) });
    await setUpOn(other);
    const made = await sailTask();
    const settings = holdSettings();
    const going = board.integrations.sailSettled();
    try {
      await vi.waitFor(() => expect(settings.state.waiting).toBe(true), SERVER_WAIT);
      await asOwner(() => board.integrations.fleetSync.reassign(made.id, other.machine.id, "user"));
      asOwner(() => board.services.tasks.update(made.id, change, "user"));
    } finally {
      settings.open();
      await going;
    }
    if (restore) asOwner(() => board.services.tasks.update(made.id, restore, "user"));
    asOwner(() => board.services.approvals.approve(made.id, board.services.tasks.summary(made.id).gate?.version ?? ""));
    await board.integrations.sailSettled();
    expect(board.services.sail.runsForTask(made.id, 10)).toMatchObject([
      { status: "skipped", summary: expect.stringContaining("isn't held by engine any more") },
    ]);
    expect([agents.length, elsewhere.length]).toEqual([0, 0]);
  });

  it("isn't sent once its owner turned Sail off and stopped the task", async () => {
    const { board, agents, sailTask, holdSettings, stopWhileHeld } = await setup();
    const made = await sailTask();
    const settings = holdSettings();
    const going = board.integrations.sailSettled();
    try {
      await vi.waitFor(() => expect(settings.state.waiting).toBe(true), SERVER_WAIT);
      asOwner(() => board.services.tasks.update(made.id, { sail: false }, "user"));
      await stopWhileHeld(made.id, settings);
    } finally {
      settings.open();
      await going;
    }
    expect(agents).toHaveLength(0);
  });

  it("isn't sent after Stop, even while it is still wanted", async () => {
    const { board, agents, sailTask, holdSettings, stopWhileHeld } = await setup();
    const made = await sailTask();
    const settings = holdSettings();
    const going = board.integrations.sailSettled();
    try {
      await vi.waitFor(() => expect(settings.state.waiting).toBe(true), SERVER_WAIT);
      await stopWhileHeld(made.id, settings);
    } finally {
      settings.open();
      await going;
    }
    expect(agents).toHaveLength(0);
  });

  it("isn't sent to the old machine once its task was reassigned", async () => {
    const { board, machine, agents, automation, later, task, holdSettings, addRunner, setUpOn, sync } = await setup();
    const elsewhere: RunnerRequest[] = [];
    const other = await addRunner("laptop", { integrations: overridesFor(elsewhere) });
    await setUpOn(other);
    automation("Tell", ON_PLANNED);
    later(1);
    const made = task("Build it");
    await asOwner(() => board.integrations.fleetSync.handOver(made.id, machine.id, "user"));
    await sync();
    const settings = holdSettings();
    const going = board.integrations.sailSettled();
    try {
      await vi.waitFor(() => expect(settings.state.waiting).toBe(true), SERVER_WAIT);
      await asOwner(() => board.integrations.fleetSync.reassign(made.id, other.machine.id, "user"));
      expect(board.services.holds.get(made.id)?.machineId).toBe(other.machine.id);
    } finally {
      settings.open();
      await going;
    }
    expect(agents).toHaveLength(0);
  });

  it("isn't sent when the machine refused the board's settings, and says so", async () => {
    const { board, agents, automation, later } = await setup();
    const key = automation("Weekly", HOURLY);
    const fleet = board.integrations.fleet;
    const request = fleet.request.bind(fleet);
    let failed = 0;
    vi.spyOn(fleet, "request").mockImplementation((id, path, ...rest) => {
      if (path === "/fleet/settings") {
        failed++;
        return Promise.resolve(new Response("failed", { status: 500 }));
      }
      return request(id, path, ...rest);
    });
    later(61);
    await board.integrations.sailSettled();
    expect(failed).toBeGreaterThan(0);
    expect(agents).toHaveLength(0);
    const [run] = board.services.sail.history({ automation: key, limit: 10 }).runs;
    expect(run?.status).toBe("failed");
    expect(run?.error).toContain("settings");
  });

  it("without a hold (a custom automation's), isn't sent after Stop", async () => {
    const { board, agents, automation, later, task, holdSettings, stopWhileHeld } = await setup();
    automation("Tell", ON_PLANNED);
    later(1);
    const made = task("Build it");
    expect(board.services.holds.get(made.id)).toBeNull();
    const settings = holdSettings();
    const going = board.integrations.sailSettled();
    try {
      await vi.waitFor(() => expect(settings.state.waiting).toBe(true), SERVER_WAIT);
      await stopWhileHeld(made.id, settings);
    } finally {
      settings.open();
      await going;
    }
    expect(agents).toHaveLength(0);
  });
});

describe("a start whose machine is checked again right before it is sent", () => {
  // Past VERIFIED_FOR_MS, the POST first reads the machine's descriptor again: the fence is asked after that, right
  // before the request goes out, not only before the check.
  it("isn't sent when its task needs approval again meanwhile", async () => {
    const { board, agents, sailTask, later, holdNext } = await setup();
    const made = await sailTask();
    later(1);
    const check = holdNext("/machine/descriptor");
    const going = board.integrations.sailSettled();
    try {
      await vi.waitFor(() => expect(check.state.waiting).toBe(true), SERVER_WAIT);
      asRequester({ kind: "client", id: "non-owner", name: "agent" }, () =>
        board.services.tasks.update(made.id, { description: "Changed before start" }, "agent"),
      );
      expect(board.services.tasks.summary(made.id).gate?.needed).toBe(true);
    } finally {
      check.open();
      await going;
    }
    expect(agents).toHaveLength(0);
  });

  it("isn't sent once the task was stopped meanwhile", async () => {
    const { board, agents, sailTask, later, holdNext } = await setup();
    const made = await sailTask();
    later(1);
    const check = holdNext("/machine/descriptor");
    const going = board.integrations.sailSettled();
    let stopping: Promise<unknown> = Promise.resolve();
    try {
      await vi.waitFor(() => expect(check.state.waiting).toBe(true), SERVER_WAIT);
      stopping = board.integrations.stopTask(made.id, "requested");
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      check.open();
      await going;
      await stopping;
    }
    expect(agents).toHaveLength(0);
  });

  it("isn't sent to the old machine once its task was reassigned meanwhile", async () => {
    const { board, machine, agents, automation, later, task, holdNext, addRunner, setUpOn, sync } = await setup();
    const elsewhere: RunnerRequest[] = [];
    const other = await addRunner("laptop", { integrations: overridesFor(elsewhere) });
    await setUpOn(other);
    automation("Tell", ON_PLANNED);
    later(1);
    const made = task("Build it");
    await asOwner(() => board.integrations.fleetSync.handOver(made.id, machine.id, "user"));
    await sync();
    later(1);
    const check = holdNext("/machine/descriptor");
    const going = board.integrations.sailSettled();
    try {
      await vi.waitFor(() => expect(check.state.waiting).toBe(true), SERVER_WAIT);
      await asOwner(() => board.integrations.fleetSync.reassign(made.id, other.machine.id, "user"));
      expect(board.services.holds.get(made.id)?.machineId).toBe(other.machine.id);
    } finally {
      check.open();
      await going;
    }
    expect(agents).toHaveLength(0);
  });
});

describe("a start whose task was changed and approved again on its way", () => {
  it("isn't sent with the task as it was before", async () => {
    const { board, agents, sailTask, holdSettings } = await setup();
    const made = await sailTask();
    const settings = holdSettings();
    const going = board.integrations.sailSettled();
    try {
      await vi.waitFor(() => expect(settings.state.waiting).toBe(true), SERVER_WAIT);
      asRequester({ kind: "client", id: "non-owner", name: "agent" }, () =>
        board.services.tasks.update(made.id, { title: "Do something else" }, "agent"),
      );
      const version = board.services.tasks.summary(made.id).gate?.version ?? "";
      asOwner(() => board.services.approvals.approve(made.id, version));
      expect(board.services.tasks.summary(made.id).gate?.needed).toBe(false);
    } finally {
      settings.open();
      await going;
    }
    // What was approved is the new title: a start that set out with the old one is left, and the next pass sends it.
    expect(agents.map((a) => a.carriedTask?.title ?? a.run.summary)).not.toContain("Build it");
  });
});

describe("a start whose settings didn't reach the machine", () => {
  it("isn't sent until the machine has the board's settings", async () => {
    const { board, agents, automation, later } = await setup();
    automation("Weekly", HOURLY);
    const fleet = board.integrations.fleet;
    const request = fleet.request.bind(fleet);
    const order: string[] = [];
    let failed = 0;
    vi.spyOn(fleet, "request").mockImplementation(async (id, path, ...rest) => {
      if (path === "/fleet/settings" && failed++ === 0) throw new Error("The machine didn't answer within 10 seconds");
      const res = await request(id, path, ...rest);
      if (res.ok) order.push(path);
      return res;
    });
    later(61);
    await board.integrations.sailSettled();
    expect(failed).toBeGreaterThan(1);
    expect(agents).toHaveLength(1);
    expect(order.indexOf("/fleet/settings")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("/fleet/settings")).toBeLessThan(order.indexOf("/fleet/jobs"));
  });
});

describe("Stop while a start waits to try its machine again", () => {
  it("ends it at once, not after the wait", async () => {
    const { board, agents, sailTask } = await setup();
    const made = await sailTask();
    const fleet = board.integrations.fleet;
    const request = fleet.request.bind(fleet);
    let tries = 0;
    vi.spyOn(fleet, "request").mockImplementation((id, path, ...rest) => {
      if (path === "/fleet/jobs") {
        tries++;
        return Promise.reject(new Error("The connection is closed"));
      }
      return request(id, path, ...rest);
    });
    const going = board.integrations.sailSettled();
    await vi.waitFor(() => expect(tries).toBe(1), SERVER_WAIT);
    const at = performance.now();
    const stopped = await board.integrations.stopTask(made.id, "requested");
    // A retry waits two seconds and more; the stop doesn't wait for it.
    expect(performance.now() - at).toBeLessThan(1500);
    expect(stopped.left).toEqual([]);
    expect(stopped.stopped).toHaveLength(1);
    await going;
    expect(tries).toBe(1);
    expect(agents).toHaveLength(0);
  });
});

describe("a task's command on its way to a machine", () => {
  it("isn't sent again after Stop", async () => {
    const { board, commands, automation, later, task, sync, machine } = await setup();
    automation("Release", ON_PLANNED, CustomAction.parse({ kind: "shell", command: "make release" }));
    later(1);
    const made = task("Build it");
    await asOwner(() => board.integrations.fleetSync.handOver(made.id, machine.id, "user"));
    await sync();
    const fleet = board.integrations.fleet;
    const request = fleet.request.bind(fleet);
    let tries = 0;
    vi.spyOn(fleet, "request").mockImplementation((id, path, ...rest) => {
      if (path === "/fleet/jobs" && tries++ === 0) return Promise.reject(new Error("The connection is closed"));
      return request(id, path, ...rest);
    });
    const going = board.integrations.sailSettled();
    await vi.waitFor(() => expect(tries).toBe(1), SERVER_WAIT);
    await board.integrations.stopTask(made.id, "requested");
    await going;
    expect(commands).toHaveLength(0);
  });

  /** Fails the first POST of a job, as a dropped connection: the next try comes after a wait. */
  const firstTryLost = (board: Awaited<ReturnType<typeof setup>>["board"]) => {
    const fleet = board.integrations.fleet;
    const request = fleet.request.bind(fleet);
    const state = { tries: 0 };
    vi.spyOn(fleet, "request").mockImplementation((id, path, ...rest) => {
      if (path === "/fleet/jobs" && state.tries++ === 0) return Promise.reject(new Error("The connection is closed"));
      return request(id, path, ...rest);
    });
    return state;
  };

  it("isn't sent again once its automation was switched off", async () => {
    const { board, commands, automation, later, task, sync, machine } = await setup();
    const key = automation("Release", ON_PLANNED, CustomAction.parse({ kind: "shell", command: "make release" }));
    later(1);
    const made = task("Build it");
    await asOwner(() => board.integrations.fleetSync.handOver(made.id, machine.id, "user"));
    await sync();
    const lost = firstTryLost(board);
    const going = board.integrations.sailSettled();
    await vi.waitFor(() => expect(lost.tries).toBe(1), SERVER_WAIT);
    asOwner(() => board.services.sail.setScope("board", null, key, { mode: "off" }));
    await going;
    expect(commands).toHaveLength(0);
  });

  it("without a task, isn't sent again once its automation was put in Preview", async () => {
    const { board, commands, automation, later } = await setup();
    const key = automation("Nightly", HOURLY, CustomAction.parse({ kind: "shell", command: "make nightly" }));
    later(61);
    const lost = firstTryLost(board);
    const going = board.integrations.sailSettled();
    await vi.waitFor(() => expect(lost.tries).toBe(1), SERVER_WAIT);
    asOwner(() => board.services.sail.setScope("board", null, key, { mode: "preview" }));
    await going;
    expect(commands).toHaveLength(0);
  });
});

describe("Stop while the task's machine can't be reached", () => {
  it("still ends the start on its way there, and says the machine wasn't reached", async () => {
    const { board, agents, sailTask, net } = await setup();
    const made = await sailTask();
    net.up = false;
    const going = board.integrations.sailSettled();
    await vi.waitFor(
      () => expect(board.services.sail.runsForTask(made.id, 5).some((r) => r.status === "running")).toBe(true),
      SERVER_WAIT,
    );
    const stopped = await board.integrations.stopTask(made.id, "requested");
    expect(stopped.stopped).toHaveLength(1);
    expect(stopped.left.join(" ")).toContain("can't be reached");
    net.up = true;
    await going;
    expect(agents).toHaveLength(0);
  });
});

describe("a run sent before its task was reassigned", () => {
  it("is read again after a restart on the machine it was sent to", async () => {
    const { board, runner, machine, agents, automation, later, task, net, addRunner, setUpOn, sync } = await setup();
    const other = await addRunner("laptop", { integrations: overridesFor([]) });
    await setUpOn(other);
    automation("Tell", ON_PLANNED);
    later(1);
    const made = task("Build it");
    await asOwner(() => board.integrations.fleetSync.handOver(made.id, machine.id, "user"));
    await sync();
    const held = gate();
    let waiting = false;
    net.answering = async (path) => {
      if (path === "/fleet/jobs") {
        waiting = true;
        await held.promise;
      }
    };
    const going = board.integrations.sailSettled();
    try {
      await vi.waitFor(() => expect(agents).toHaveLength(1), SERVER_WAIT);
      expect(waiting).toBe(true);
      await asOwner(() => board.integrations.fleetSync.reassign(made.id, other.machine.id, "user"));
      const { run } = agents[0]!;
      expect(runner.services.sail.adopted(run.id)?.status).toBe("succeeded");
      const recovery = board.services.sail.recover();
      const again = recovery.reattach.find((r) => r.run.id === run.id);
      expect(again?.machineId).toBe(machine.id);
    } finally {
      held.open();
      await going;
    }
  });
});

describe("a start without a hold", () => {
  it("isn't sent once its custom automation was switched off", async () => {
    const { board, agents, automation, later, task, holdSettings } = await setup();
    const key = automation("Tell", ON_PLANNED);
    later(1);
    task("Build it");
    const settings = holdSettings();
    const going = board.integrations.sailSettled();
    try {
      await vi.waitFor(() => expect(settings.state.waiting).toBe(true), SERVER_WAIT);
      asOwner(() => board.services.sail.setScope("board", null, key, { mode: "off" }));
    } finally {
      settings.open();
      await going;
    }
    expect(agents).toHaveLength(0);
    expect(board.services.sail.history({ automation: key, limit: 10 }).runs).toMatchObject([{ status: "skipped" }]);
  });
});

describe("a start retried while its machine is away", () => {
  it("isn't sent to the old machine after a forced pull-back and give-up", async () => {
    let starts = 0;
    const pair = await createBoardAndRunner({
      runner: {
        log: { info() {}, warn() {} },
        runnerHost: {
          logins: {
            find: (name: string) => `/usr/bin/${name}`,
            run: () => Promise.resolve({ code: 0, stdout: '{"loggedIn":true}', stderr: "" }),
          },
        },
        runAgent: () => {
          starts++;
          return Promise.resolve(JSON.stringify({ type: "result", subtype: "success", result: "Done" }));
        },
      },
    });
    stops.push(pair.stop);
    const { board, machine, net } = pair;
    const s = board.services;
    const b = board.integrations;
    s.settings.update({ providers: [{ id: "claude-code", enabled: true, cliPath: null }] });
    const remote = "github.com/acme/app";
    const p = s.projects.create({ title: "App", repository: remote });
    await pair.setUpFor({ id: p.id, title: "App", remote, remoteUrl: `https://${remote}` });
    await b.fleet.check(machine.id);
    const t = asOwner(() => s.tasks.create({ projectId: p.id, title: "Edit", plan: PLAN, sail: true }));
    asOwner(() => s.tasks.setRunOn(t.id, "any", "user"));
    const run = s.sail.start(
      s.sail.record({
        automation: "start_planned",
        candidate: { dedupeKey: t.id, summary: "Test", taskId: t.id, projectId: p.id },
        dryRun: false,
      })!.id,
    );
    await handOverAtStart(s, b.fleetSync, { run }, (id) => pickFor(s, b.fleet, id, pair.clock.now));
    await b.remoteWork.syncSettings(machine.id);
    await pair.link(false);
    const work = b.remoteWork
      .runner({ start: () => Promise.reject(new Error("local")) })
      .start({
        run,
        operation: "taskRun",
        prompt: "Edit",
        options: { runner: "headless", modelChoice: { provider: "claude-code", model: "haiku" } },
      })
      .catch((error: unknown) => error);
    await new Promise((resolve) => setTimeout(resolve, 80));
    s.disconnects.disconnected(machine.id);
    await asOwner(() => b.fleetSync.pullBack(t.id, { force: true }, "user"));
    await pair.link(true);
    await b.fleetSync.handBackFinished(machine.id);
    await vi.waitFor(() => expect(s.holds.toGiveUp(machine.id)).not.toContain(t.id), SERVER_WAIT);
    await work;
    expect(net.sent.filter((x) => x.path === "/fleet/jobs")).toHaveLength(0);
    expect(starts).toBe(0);
  });
});

describe("a give-up that comes late", () => {
  /** Agents on the machine that run until they are stopped: whether each was. */
  const untilStopped = () => {
    const aborted: boolean[] = [];
    const start: Runner["start"] = (request) => {
      const i = aborted.push(false) - 1;
      return new Promise((_resolve, reject) => {
        request.signal?.addEventListener(
          "abort",
          () => {
            aborted[i] = true;
            reject(request.signal!.reason as Error);
          },
          { once: true },
        );
      });
    };
    return { aborted, start };
  };

  /** A task held by the machine with a custom agent queued for it, which goes once Sail settles. */
  const heldWithAgent = async (start: Runner["start"]) => {
    const made = await setup({ start });
    made.automation("Tell", ON_PLANNED);
    made.later(1);
    const task = made.task("Build it");
    await asOwner(() => made.board.integrations.fleetSync.handOver(task.id, made.machine.id, "user"));
    await made.sync();
    return { ...made, held: task };
  };

  it("leaves the agent the machine started for the task since alone, when its request comes late", async () => {
    const { aborted, start } = untilStopped();
    const { board, runner, machine, agents, held, sync } = await heldWithAgent(start);
    const release = runner.integrations.runnerHost.release;
    const giveUp = release.giveUp.bind(release);
    const late = gate();
    let came = 0;
    const gaveUp: Array<Promise<unknown>> = [];
    vi.spyOn(release, "giveUp").mockImplementation((...args) => {
      came++;
      const after = late.promise.then(() => giveUp(...args));
      gaveUp.push(after);
      return after;
    });
    await asOwner(() => board.integrations.fleetSync.pullBack(held.id, {}, "user"));
    await vi.waitFor(() => expect(came).toBe(1), SERVER_WAIT);
    // Handed straight back, and its agent started there before the loss reached the machine.
    await asOwner(() => board.integrations.fleetSync.handOver(held.id, machine.id, "user"));
    await sync();
    void board.integrations.sailSettled();
    await vi.waitFor(() => expect(agents).toHaveLength(1), SERVER_WAIT);
    late.open();
    await Promise.all(gaveUp);
    expect(aborted).toEqual([false]);
    expect(board.services.holds.get(held.id)?.machineId).toBe(machine.id);
    await board.integrations.stopTask(held.id, "requested");
    expect(aborted).toEqual([true]);
  });

  it("leaves the agent alone, and the task on the machine, when its answer comes late", async () => {
    const { aborted, start } = untilStopped();
    const { board, machine, agents, held, sync, net } = await heldWithAgent(start);
    const late = gate();
    const answered = { at: false };
    net.answering = async (path) => {
      if (path.endsWith("/give-up")) {
        answered.at = true;
        await late.promise;
      }
    };
    await asOwner(() => board.integrations.fleetSync.pullBack(held.id, {}, "user"));
    await vi.waitFor(() => expect(answered.at).toBe(true), SERVER_WAIT);
    await asOwner(() => board.integrations.fleetSync.handOver(held.id, machine.id, "user"));
    await sync();
    void board.integrations.sailSettled();
    await vi.waitFor(() => expect(agents).toHaveLength(1), SERVER_WAIT);
    late.open();
    net.answering = null;
    await vi.waitFor(() => expect(board.services.holds.toGiveUp(machine.id)).toEqual([]), SERVER_WAIT);
    expect(aborted).toEqual([false]);
    expect(board.services.holds.get(held.id)?.machineId).toBe(machine.id);
    await board.integrations.stopTask(held.id, "requested");
    expect(aborted).toEqual([true]);
  });
});

describe("a board that counts lower than its machine", () => {
  it("catches up with what the machine refuses below before it sends a start there", async () => {
    const { board, runner, agents, sailTask } = await setup();
    const made = await sailTask();
    // A board file that lost its counts (a new one, say) meets a machine that kept what it was told.
    runner.services.holds.revoke(made.id, 10);
    expect(board.services.holds.fence(made.id)).toBeLessThan(10);
    await board.integrations.sailSettled();
    expect(agents).toHaveLength(1);
    expect(board.services.holds.fence(made.id)).toBeGreaterThanOrEqual(10);
  });
});

describe("a start whose machine is asked what it refuses first", () => {
  it("isn't sent with the task as it was before a change made while the board asked", async () => {
    const { board, agents, automation, later, task, holdNext } = await setup();
    automation("Tell", ON_PLANNED, CustomAction.parse({ kind: "agent", prompt: "Work on {{task.title}}" }));
    later(1);
    const fences = holdNext("/fleet/fences");
    const made = task("Build it");
    const going = board.integrations.sailSettled();
    await vi.waitFor(() => expect(fences.state.waiting).toBe(true), SERVER_WAIT);
    board.services.tasks.update(made.id, { title: "Do something else" }, "user");
    fences.open();
    await going;
    expect(agents).toHaveLength(0);
  });
});

describe("a count a machine says it refuses below", () => {
  it("moves only the count of the task being sent, and never one too large to count on", async () => {
    const { board, runner, agents, sailTask, task } = await setup();
    const other = task("Something else");
    const made = await sailTask();
    runner.services.holds.revoke(other.id, Number.MAX_SAFE_INTEGER);
    runner.services.holds.revoke(made.id, 12);
    await board.integrations.sailSettled();
    expect(agents).toHaveLength(1);
    expect(board.services.holds.fence(made.id)).toBeGreaterThanOrEqual(12);
    // Another task's count is the board's own, and Stop still counts on from it.
    expect(board.services.holds.fence(other.id)).toBeLessThan(1000);
    expect(() => board.services.holds.stopped(other.id)).not.toThrow();
  });

  it("brings a count no board could count on from back to where Stop counts on from it", async () => {
    const { board, task } = await setup();
    const made = task("Build it");
    board.db
      .prepare("INSERT INTO task_fences (task_id, seq, stopped_seq) VALUES (?, ?, ?)")
      .run(made.id, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
    expect(createRepos(board.db).holds.capFences()).toBe(1);
    // Into the range a board counts on from, strictly: each stop after it is a count of its own.
    const first = board.services.holds.stopped(made.id);
    expect(first).toBeGreaterThan(FENCE_LIMIT);
    expect(board.services.holds.stopped(made.id)).toBe(first + 1);
  });

  describe("a board opened again after counting past what it takes from machines", () => {
    /** A board on a file, its task's counts caught up with a machine that refuses below `FENCE_LIMIT`, then stopped. */
    const stoppedPastLimit = async () => {
      const folder = mkdtempSync(join(tmpdir(), "fences-"));
      const dbPath = join(folder, "board.sqlite");
      const made = await setup({ dbPath });
      // Last, after the pair has stopped: the file is closed before its folder goes.
      stops.push(() => {
        made.board.db.close();
        rmSync(folder, { recursive: true, force: true });
      });
      const sailed = await made.sailTask();
      made.runner.services.holds.revoke(sailed.id, FENCE_LIMIT);
      expect(made.board.services.holds.catchUp(sailed.id, FENCE_LIMIT)).toBe(FENCE_LIMIT);
      const stopped = made.board.services.holds.stopped(sailed.id);
      await made.board.integrations.fleetSync.stopHeld(sailed.id, stopped);
      expect(stopped).toBe(FENCE_LIMIT + 1);
      /** As a restart does: the board's services are made again on the same file. */
      const reopen = () => createTestHarness({ dbPath }).db.close();
      return { ...made, made: sailed, stopped, reopen };
    };

    it("keeps its own counts, so a stop after it is a count of its own", async () => {
      const { board, made, stopped, reopen } = await stoppedPastLimit();
      reopen();
      expect(board.services.holds.fence(made.id)).toBe(stopped);
      expect(board.services.holds.stopped(made.id)).toBe(stopped + 1);
    });

    it("starts the task's next run on the machine that was told of the stop", async () => {
      const { board, agents, reopen } = await stoppedPastLimit();
      reopen();
      await board.integrations.sailSettled();
      expect(agents).toHaveLength(1);
    });
  });

  it("still ends a start on its way after two stops, when its machine refuses below the highest count taken", async () => {
    const { board, runner, net, agents, sailTask } = await setup();
    const made = await sailTask();
    runner.services.holds.revoke(made.id, FENCE_LIMIT);
    let open!: () => void;
    const held = new Promise<void>((resolve) => (open = resolve));
    const arrived = { at: false };
    net.arriving = async (path) => {
      if (path === "/fleet/jobs" && !arrived.at) {
        arrived.at = true;
        await held;
      }
    };
    const going = board.integrations.sailSettled();
    await vi.waitFor(() => expect(arrived.at).toBe(true), SERVER_WAIT);
    // As Stop does from another process: counted, and told to the machine, with no signal here to end the start.
    const counted = [board.services.holds.stopped(made.id), board.services.holds.stopped(made.id)];
    expect(counted[1]).toBe(counted[0]! + 1);
    for (const fence of counted) await board.integrations.fleetSync.stopHeld(made.id, fence);
    open();
    await going;
    expect(agents).toHaveLength(0);
  });

  it("sends nothing for a task at the last count a board takes, and counts no stop past it", async () => {
    const { board, agents, sailTask } = await setup();
    const made = await sailTask();
    board.db
      .prepare("UPDATE task_fences SET seq = ?, stopped_seq = ? WHERE task_id = ?")
      .run(FENCE_COUNT_MAX, FENCE_COUNT_MAX, made.id);
    expect(() => board.services.holds.stopped(made.id)).toThrow(/can't be moved on/);
    expect(board.services.holds.fence(made.id)).toBe(FENCE_COUNT_MAX);
    await board.integrations.sailSettled();
    expect(agents).toHaveLength(0);
  });

  it("doesn't keep Stop from stopping the task when its count can't be moved on", async () => {
    const { board, sailTask } = await setup();
    const made = await sailTask();
    vi.spyOn(board.services.holds, "stopped").mockImplementation(() => {
      throw new RangeError("Value is too large to be represented as a JavaScript number");
    });
    const stopped = vi.spyOn(board.integrations.fleetSync, "stopHeld");
    await board.integrations.stopTask(made.id, "requested");
    expect(stopped).toHaveBeenCalledWith(made.id, undefined);
  });

  it("is passed over when it is too large to be one the board sent, and the start goes on", async () => {
    const { board, runner, sailTask } = await setup();
    const made = await sailTask();
    runner.services.holds.revoke(made.id, Number.MAX_SAFE_INTEGER);
    await board.integrations.sailSettled();
    expect(board.services.holds.fence(made.id)).toBeLessThan(1000);
    expect(() => board.services.holds.stopped(made.id)).not.toThrow();
  });
});

describe("a start whose first read of what its machine refuses fails", () => {
  it("sends the count it caught up with on the next try, and runs once", async () => {
    const { board, runner, net, agents, automation, later, task } = await setup();
    automation("Tell", ON_PLANNED);
    later(1);
    const made = task("Build it");
    runner.services.holds.revoke(made.id, 10);
    let failed = false;
    net.rewrite = (path, res) => {
      if (path === "/fleet/fences" && !failed) {
        failed = true;
        return Response.json({ error: { code: "INTERNAL", message: "busy" } }, { status: 503 });
      }
      return res;
    };
    await board.integrations.sailSettled();
    for (let i = 0; i < 3 && agents.length === 0; i++) await board.integrations.sailSettled();
    expect(failed).toBe(true);
    expect(agents).toHaveLength(1);
    expect(board.services.holds.fence(made.id)).toBeGreaterThanOrEqual(10);
  });
});

describe("a stop made while the board reads what the machine refuses", () => {
  it("isn't undone by the count the board catches up to", async () => {
    const { board, runner, agents, sailTask, holdNext } = await setup();
    const made = await sailTask();
    runner.services.holds.revoke(made.id, 10);
    const fences = holdNext("/fleet/fences");
    const going = board.integrations.sailSettled();
    await vi.waitFor(() => expect(fences.state.waiting).toBe(true), SERVER_WAIT);
    // From another process: counted, and told to the machine, with no signal here to end the start.
    const n = board.services.holds.stopped(made.id);
    await board.integrations.fleetSync.stopHeld(made.id, n);
    fences.open();
    await going;
    expect(agents).toHaveLength(0);
  });
});

describe("a machine's project-run job", () => {
  it("is refused when it was sent under a hold the machine was told it lost since", async () => {
    let starts = 0;
    const pair = await createBoardAndRunner({
      runner: {
        log: { warn() {}, info() {} },
        runAgent: () => {
          starts++;
          return Promise.resolve(JSON.stringify({ type: "result", subtype: "success", result: "Done" }));
        },
      },
    });
    stops.push(pair.stop);
    const { board, runner, machine } = pair;
    const folder = mkdtempSync(join(tmpdir(), "dispatch-fence-"));
    stops.push(() => rmSync(folder, { recursive: true, force: true }));
    runner.services.settings.update({ providers: [{ id: "claude-code", enabled: true, cliPath: null }] });
    const project = asOwner(() =>
      board.services.projects.create({ title: "Notes", onMachine: { machineId: machine.id, folder } }),
    );
    // Flagged, as a start of it is: the machine asks Cortex before it launches one (startCheck).
    const task = asOwner(() =>
      board.services.tasks.create({ title: "Edit", projectId: project.id, plan: PLAN, sail: true }),
    );
    // Start planned is on, as for a start of it: the machine's check before the launch asks that too.
    asOwner(() => board.services.sail.setScope("board", null, SAIL_START_PLANNED, { mode: "on" }));
    const host = runner.integrations.runnerHost;
    const carried = await board.integrations.remoteWork.carried(task.id, machine.id);
    // Cortex numbers what it does to a task (task_fences): the loss was its second, so what it sent before is refused.
    await host.release.giveUp(task.id, carried, 2);
    const jobFor = async (id: string, fence: number) => {
      const run = board.services.sail.start(
        board.services.sail.record({
          automation: "start_planned",
          candidate: { dedupeKey: id, summary: "Test", taskId: task.id, projectId: project.id },
          dryRun: false,
        })!.id,
      );
      // As Cortex records a run it sends a machine (sendRun), which the machine's check before the launch asks about.
      board.services.sail.ranOn(run.id, machine.id);
      await host.work.start({
        id: run.id,
        kind: "project-run",
        taskId: task.id,
        fence,
        project: { id: project.id, title: project.title, folder, remote: null, remoteUrl: null },
        params: {
          request: {
            run,
            carriedTask: board.services.tasks.summary(task.id),
            operation: "taskRun",
            prompt: "Edit",
            options: { runner: "headless", modelChoice: { provider: "claude-code", model: "haiku" } },
          },
        },
      });
      return run.id;
    };
    const ended = async (id: string) => {
      await vi.waitFor(async () => expect((await host.work.read(id, 0, 0)).state).not.toBe("running"), SERVER_WAIT);
      return host.work.read(id, 0, 0);
    };
    const staleId = await jobFor("stale", 1);
    const stale = await ended(staleId);
    expect(stale).toMatchObject({ state: "failed", error: { name: "RunAbandonedError" } });
    expect(starts).toBe(0);
    // Handed to it again since: a run under the new hold starts, whatever the clocks said.
    // Cortex ends the refused start as it reads the job, so it isn't taken for one still going.
    board.services.sail.finish(staleId, { status: "failed", summary: "Refused" });
    // Cortex's own count is where the new hold put it, which its start grant goes by (ADR 0048).
    board.services.holds.catchUp(task.id, 3);
    const freshId = await jobFor("fresh", 3);
    expect(await ended(freshId)).toMatchObject({ state: "done" });
    expect(starts).toBe(1);
    // Cortex ends it and its session as it reads the job, so neither is taken for an agent still at work.
    board.services.sail.finish(freshId, { status: "succeeded", summary: "Done" });
    for (const link of board.services.tasks.summary(task.id).links) {
      if (link.kind === "agent_session")
        board.services.links.setSnapshot(link.id, { status: "finished", inApp: false });
    }
    // A stop that reaches the machine before the run it overtook is refused it too: by the stop, nothing else.
    await host.stopper.stop(task.id, "requested", [], 5);
    expect(await ended(await jobFor("overtaken", 4))).toMatchObject({
      state: "failed",
      error: { name: "RunAbandonedError", message: expect.stringMatching(/stopped after this was sent/) },
    });
    expect(starts).toBe(1);
  });

  it("is refused after a restart when the loss came before it", async () => {
    const pair = await createBoardAndRunner({ runner: { log: { warn() {}, info() {} } } });
    stops.push(pair.stop);
    const { board, runner, machine } = pair;
    const folder = mkdtempSync(join(tmpdir(), "dispatch-fence-"));
    stops.push(() => rmSync(folder, { recursive: true, force: true }));
    const project = asOwner(() =>
      board.services.projects.create({ title: "Notes", onMachine: { machineId: machine.id, folder } }),
    );
    const task = asOwner(() => board.services.tasks.create({ title: "Edit", projectId: project.id, plan: PLAN }));
    const carried = await board.integrations.remoteWork.carried(task.id, machine.id);
    await runner.integrations.runnerHost.release.giveUp(task.id, carried, 7);
    // What the machine was told outlives its process: the services read it from its database.
    expect(runner.services.holds.revoked(task.id, 6)).toBe(true);
    expect(runner.services.holds.revoked(task.id, 7)).toBe(false);
  });

  it("gives up each loss of the task in turn, each with a stop of its own", async () => {
    const pair = await createBoardAndRunner({ runner: { log: { warn() {}, info() {} } } });
    stops.push(pair.stop);
    const { board, runner, machine } = pair;
    const folder = mkdtempSync(join(tmpdir(), "dispatch-fence-"));
    stops.push(() => rmSync(folder, { recursive: true, force: true }));
    const project = asOwner(() =>
      board.services.projects.create({ title: "Notes", onMachine: { machineId: machine.id, folder } }),
    );
    const task = asOwner(() => board.services.tasks.create({ title: "Edit", projectId: project.id, plan: PLAN }));
    const carried = await board.integrations.remoteWork.carried(task.id, machine.id);
    const host = runner.integrations.runnerHost;
    const stop = host.stopper.stop.bind(host.stopper);
    const held = gate();
    let calls = 0;
    vi.spyOn(host.stopper, "stop").mockImplementation(async (...args) => {
      const out = await stop(...args);
      // The first give-up has stopped what it found, and is still pushing.
      if (++calls === 1) await held.promise;
      return out;
    });
    const first = host.release.giveUp(task.id, carried, 2);
    await vi.waitFor(() => expect(calls).toBe(1), SERVER_WAIT);
    // Handed back to it and started there meanwhile, then lost again.
    let aborted = false;
    const work = host.stopper.guard(
      task.id,
      "Start planned",
      (signal) =>
        new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => ((aborted = true), resolve()), { once: true }),
        ),
    );
    work.catch(() => {});
    const second = host.release.giveUp(task.id, carried, 4);
    held.open();
    await Promise.all([first, second]);
    expect(calls).toBe(2);
    expect(aborted).toBe(true);
  });

  it("doesn't start the agent when its task is stopped while the job readies its branch", async () => {
    const folder = mkdtempSync(join(tmpdir(), "dispatch-fence-"));
    stops.push(() => rmSync(folder, { recursive: true, force: true }));
    const plain = join(folder, "plain");
    mkdirSync(plain);
    const pair = await createBoardAndRunner({ runner: { log: { warn() {}, info() {} } } });
    stops.push(pair.stop);
    const { board, machine } = pair;
    const project = asOwner(() =>
      board.services.projects.create({ title: "Notes", onMachine: { machineId: machine.id, folder: plain } }),
    );
    const task = asOwner(() => board.services.tasks.create({ title: "Edit", projectId: project.id, plan: PLAN }));
    const run = board.services.sail.start(
      board.services.sail.record({
        automation: "start_planned",
        candidate: { dedupeKey: "test", summary: "Test", taskId: task.id, projectId: project.id },
        dryRun: false,
      })!.id,
    );
    let starts = 0;
    const fetching = gate();
    let waiting = false;
    const machineApp = createTestHarness({
      role: "runner",
      integrations: {
        log: { warn() {}, info() {} },
        runAgent: () => {
          starts++;
          return Promise.resolve(JSON.stringify({ type: "result", subtype: "success", result: "Done" }));
        },
        sailGit: async (args, cwd) => {
          if (args[0] === "fetch") {
            waiting = true;
            await fetching.promise;
          }
          return { code: 0, stdout: args[0] === "symbolic-ref" ? "origin/main" : cwd, stderr: "" };
        },
      },
    });
    stops.push(() => machineApp.db.close());
    machineApp.services.settings.update({ providers: [{ id: "claude-code", enabled: true, cliPath: null }] });
    const host = machineApp.integrations.runnerHost;
    await host.work.start({
      id: run.id,
      kind: "project-run",
      taskId: task.id,
      project: { id: project.id, title: project.title, folder: plain, remote: null, remoteUrl: null },
      params: {
        request: {
          run,
          carriedTask: { ...board.services.tasks.summary(task.id), integrationBranch: "integration" },
          operation: "taskRun",
          prompt: "Edit",
          options: { runner: "headless", modelChoice: { provider: "claude-code", model: "haiku" } },
        },
      },
    });
    await vi.waitFor(() => expect(waiting).toBe(true), SERVER_WAIT);
    await host.stopper.stop(task.id, "requested", []);
    fetching.open();
    await vi.waitFor(async () => expect((await host.work.read(run.id, 0, 0)).state).not.toBe("running"), SERVER_WAIT);
    expect(starts).toBe(0);
  });
});

describe("a machine's project-run job under its start lease", () => {
  it("readies nothing, not even its integration branch, once its lease refuses", async () => {
    const folder = mkdtempSync(join(tmpdir(), "dispatch-fence-"));
    stops.push(() => rmSync(folder, { recursive: true, force: true }));
    const plain = join(folder, "plain");
    mkdirSync(plain);
    const git: string[] = [];
    let starts = 0;
    const pair = await createBoardAndRunner({
      runner: {
        log: { warn() {}, info() {} },
        runAgent: () => {
          starts++;
          return Promise.resolve(JSON.stringify({ type: "result", subtype: "success", result: "Done" }));
        },
        sailGit: async (args, cwd) => {
          git.push(args[0] ?? "");
          return { code: 0, stdout: args[0] === "symbolic-ref" ? "origin/main" : cwd, stderr: "" };
        },
      },
    });
    stops.push(pair.stop);
    const { board, machine, runner } = pair;
    const project = asOwner(() =>
      board.services.projects.create({ title: "Notes", onMachine: { machineId: machine.id, folder: plain } }),
    );
    const task = asOwner(() => board.services.tasks.create({ title: "Edit", projectId: project.id, plan: PLAN }));
    const run = board.services.sail.start(
      board.services.sail.record({
        automation: "start_planned",
        candidate: { dedupeKey: "test", summary: "Test", taskId: task.id, projectId: project.id },
        dryRun: false,
      })!.id,
    );
    runner.services.settings.update({ providers: [{ id: "claude-code", enabled: true, cliPath: null }] });
    // The machine no longer works for the board when the job's handler starts: no grant can be had.
    pair.forget();
    const host = runner.integrations.runnerHost;
    await host.work.start({
      id: run.id,
      kind: "project-run",
      taskId: task.id,
      fence: 1,
      project: { id: project.id, title: project.title, folder: plain, remote: null, remoteUrl: null },
      params: {
        request: {
          run,
          carriedTask: { ...board.services.tasks.summary(task.id), integrationBranch: "integration" },
          operation: "taskRun",
          prompt: "Edit",
          options: { runner: "headless", modelChoice: { provider: "claude-code", model: "haiku" } },
        },
      },
    });
    await vi.waitFor(async () => expect((await host.work.read(run.id, 0, 0)).state).toBe("failed"), SERVER_WAIT);
    expect((await host.work.read(run.id, 0, 0)).error?.message).toContain("isn't connected to the board");
    // Nothing fetched or pushed for the integration branch, and no agent.
    expect(git).not.toContain("fetch");
    expect(git).not.toContain("push");
    expect(starts).toBe(0);
  });
});

// Astra's sequences against PR #315 (rounds 2 and 3), which the start lease closes (ADR 0048): a job that reached the
// old machine, and is let through only after the task moved on, never starts there.
describe("a job that reached a machine that wasn't told its task moved on", () => {
  async function heldJob(action: CustomAction = AGENT) {
    const t = await setup();
    const { board, machine, automation, later, task, net, addRunner, setUpOn, sync } = t;
    const elsewhere: RunnerRequest[] = [];
    const other = await addRunner("laptop", { integrations: overridesFor(elsewhere) });
    await setUpOn(other);
    automation("Tell", ON_PLANNED, action);
    later(1);
    const made = task("Build it");
    await asOwner(() => board.integrations.fleetSync.handOver(made.id, machine.id, "user"));
    await sync();
    // The jobs frame has reached the machine, which hasn't acted on it yet.
    const held = gate();
    let arrived = false;
    net.arriving = async (path) => {
      if (path === "/fleet/jobs" && !arrived) {
        arrived = true;
        await held.promise;
      }
    };
    const going = board.integrations.sailSettled();
    await vi.waitFor(() => expect(arrived).toBe(true), SERVER_WAIT);
    const reassign = () => asOwner(() => board.integrations.fleetSync.reassign(made.id, other.machine.id, "user"));
    const sent = board.services.holds.fence(made.id);
    /** Why the machine ended the run it took, as its own record says: it took it, and refused it. */
    const endedThere = () => t.runner.services.sail.adoptedForTask(made.id).map((run) => run.error);
    return { ...t, other, made, held, going, reassign, sent, endedThere };
  }

  it("doesn't start when it is let through after a reassign while the machine was away (A1)", async () => {
    const { agents, link, later, held, going, reassign, endedThere } = await heldJob();
    await link(false);
    later(4);
    await reassign();
    held.open();
    await going;
    expect(agents).toHaveLength(0);
    // It took the run, and couldn't start it: no grant without a connection.
    expect(endedThere()).toEqual([expect.stringContaining("isn't connected to the board")]);
  });

  it("doesn't start when the machine connects again before it is let through, its give-up not sent yet (R3)", async () => {
    const { board, machine, runner, made, agents, link, later, held, going, reassign, sent, endedThere } =
      await heldJob();
    await link(false);
    later(4);
    await reassign();
    // Back, and looked at, but no pass of the sync: the give-up is still to be sent.
    await link(true);
    await board.integrations.fleet.check(machine.id);
    expect(board.services.holds.toGiveUp(machine.id)).toContain(made.id);
    held.open();
    await going;
    expect(agents).toHaveLength(0);
    // Told what it lost as it connected, it refused the job as it came.
    expect(endedThere()).toEqual([]);
    // What it was owed came with the welcome, before anything was granted on the new connection.
    await expect.poll(() => runner.services.holds.revoked(made.id, sent)).toBe(true);
  });

  it("doesn't start when it is let through while the move's give-up is still on its way (R4, connected)", async () => {
    const { board, machine, made, agents, net, held, going, reassign, endedThere } = await heldJob();
    // Both ends see the link up, but the give-up is held on its way, as on a link that only looks open.
    const giveUp = gate();
    let givingUp = false;
    const jobs = net.arriving!;
    net.arriving = async (path) => {
      if (path.endsWith("/give-up")) {
        givingUp = true;
        await giveUp.promise;
      } else await jobs(path);
    };
    const moving = reassign();
    await vi.waitFor(() => expect(givingUp).toBe(true), SERVER_WAIT);
    expect(board.services.holds.toGiveUp(machine.id)).toContain(made.id);
    held.open();
    await going;
    expect(agents).toHaveLength(0);
    // It took the run, and Cortex refused it the grant: the task's count had moved on.
    expect(endedThere()).toEqual([expect.stringContaining("after this was sent")]);
    giveUp.open();
    await moving;
  });

  it("doesn't start once the machine was removed and its task handed to another (R4, removal)", async () => {
    const { board, machine, made, agents, other, link, held, going, endedThere } = await heldJob();
    await link(false);
    await board.integrations.fleet.remove(machine.id);
    await asOwner(() => board.integrations.fleetSync.handOver(made.id, other.machine.id, "user"));
    held.open();
    await going;
    expect(agents).toHaveLength(0);
    // It took the run, and couldn't start it: no grant without a connection.
    expect(endedThere()).toEqual([expect.stringContaining("isn't connected to the board")]);
  });

  it("doesn't start when the machine forgot the board before it is let through, rather than start unchecked", async () => {
    const { agents, forget, held, going, endedThere } = await heldJob();
    // Told it was removed (or `connect stop` ran) while the job waited: the store works for no Cortex now.
    forget();
    held.open();
    await going;
    expect(agents).toHaveLength(0);
    expect(endedThere()).toEqual([expect.stringContaining("isn't connected to the board")]);
  });

  it("doesn't run a task's command let through after a reassign, as it doesn't start an agent", async () => {
    const { commands, link, later, held, going, reassign } = await heldJob(
      CustomAction.parse({ kind: "shell", command: "make release" }),
    );
    await link(false);
    later(4);
    await reassign();
    held.open();
    await going;
    expect(commands).toHaveLength(0);
  });
});

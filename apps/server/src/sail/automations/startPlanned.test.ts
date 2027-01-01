import {
  checkChoice,
  checkFlags,
  CustomAction,
  customAutomationKey,
  isUnapproved,
  MOCKUP_FIRST_UNATTENDED,
  MOCKUP_FIRST_WORK,
  orchestrateNeedsLooking,
  PICK_STEP,
  SAIL_AUTO_ARCHIVE,
  type SailRun,
} from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRepos } from "../../db/repos/index.ts";
import { nextMillisecond } from "../../test/clock.ts";
import { createTestHarness } from "../../test/harness.ts";
import type { WorkMachine } from "../../fleet/cortex/workWait.ts";
import { createSailEngine, type SailEngine } from "../engine.ts";
import { cloudPlacement } from "../placement.ts";
import { NO_GIT_HOSTS } from "../../integrations/git/gitHosts.ts";
import { NO_BASE_MERGE_CHECK, RunAbandonedError, type Automation, type Runner, type RunnerRequest } from "../types.ts";
import { autoArchive } from "./autoArchive.ts";
import { SAIL_START_PLANNED, START_POLL_MS, startPlanned, startRefusalOf } from "./startPlanned.ts";
import { notStartable, startKey, wouldStart } from "../capacity.ts";
import { asRequester } from "../../services/requester.ts";
import { asOwner } from "../../test/signIn.ts";
import { machineWorkingAgents } from "../limits.ts";
import { liveAgent } from "../liveAgent.ts";
import { ownersTask, projectOnMachine } from "../../test/tasks.ts";

/** On Cortex nothing starts on a task its owner hasn't approved: the tests' tasks are the owner's, approved as made. */
const plan = { phases: [{ title: "Do", steps: [{ title: "it" }] }] };

const engines: SailEngine[] = [];
afterEach(() => {
  for (const engine of engines.splice(0)) engine.stop();
  vi.useRealTimers();
});

interface Behaviour {
  /** What the fake agent does once it is started: by default it moves the task to In Progress, as a real one does. */
  onStart?: (request: RunnerRequest, taskId: string) => void;
  /** The runner rejects with this once the agent has done its thing. */
  fail?: string;
  /** The runner gave up waiting for T3 Code because its `stillWanted` said no. */
  abandon?: boolean;
  /** Which runner it is, and so what it records: a thread, or a worktree and a session. */
  headless?: boolean;
  /** Something that changes while the runner waits for T3 Code, before it asks `stillWanted`. */
  whileWaiting?: (taskId: string) => void;
  /** The thread is on the machine, which reports on it only when it changes (fleet/cortex/sync.ts). */
  remote?: boolean;
  /** The agent is still at work until this settles. */
  working?: Promise<void>;
  /** The runner rejects at once with what this returns: a refusal from the machine, say. */
  refuse?: (taskId: string) => Error;
  /** Something that changes right before the launch, after every wait; then the runner asks `beforeLaunch`. */
  atLaunch?: (taskId: string) => void;
}

function setup(
  opts: {
    now?: () => Date;
    behaviour?: Behaviour;
    alsoBuiltIn?: Automation[];
    /** Work of a task no machine holds goes to the test's machine, as a custom automation's does. */
    sendsWork?: boolean;
  } = {},
) {
  const requests: RunnerRequest[] = [];
  let threads = 0;
  const behaviour: Behaviour = opts.behaviour ?? {};
  const h = createTestHarness({ integrations: { automations: [startPlanned, ...(opts.alsoBuiltIn ?? [])] } });
  const s = h.services;
  // One at a time, so what holds the next start back shows with two tasks.
  s.sail.updateEngine({ maxConcurrent: 1 });
  const runner: Runner = {
    start: (request, update = () => {}) => {
      requests.push(request);
      const taskId = request.run.taskId!;
      // Handed over as it starts: the machine holds the task from then on (handOverFirst).
      if (!s.holds.get(taskId)) {
        repos.holds.insert({
          taskId,
          machineId: machine.id,
          heldAt: new Date().toISOString(),
        });
      }
      if (behaviour.refuse) return Promise.reject(behaviour.refuse(taskId));
      if (behaviour.atLaunch) {
        behaviour.atLaunch(taskId);
        return (request.beforeLaunch?.() ?? Promise.resolve()).then(() =>
          Promise.reject(new Error("beforeLaunch should refuse")),
        );
      }
      if (behaviour.whileWaiting) {
        behaviour.whileWaiting(taskId);
        if (request.stillWanted?.() === false) {
          return Promise.reject(new RunAbandonedError("an older start's agent is at work again"));
        }
      }
      if (behaviour.abandon) {
        // A task started by hand while the runner waited for T3 Code.
        s.tasks.move(taskId, { status: "in_progress" }, "user");
        return request.stillWanted?.() === false
          ? Promise.reject(new RunAbandonedError("it changed while waiting for T3 Code"))
          : Promise.reject(new Error("stillWanted should say no once the task moved"));
      }
      const patch = behaviour.headless
        ? ({ runner: "headless", worktreePath: "/wt/1", sessionId: "s-1" } as const)
        : behaviour.fail
          ? ({ runner: "t3" } as const)
          : ({
              runner: "t3",
              threadUrl: s.links.add(
                taskId,
                {
                  t3Thread: {
                    environmentId: "env-1",
                    threadId: `thread-${++threads}`,
                    ...(behaviour.remote ? { machine: { id: "engine-1", name: "engine" } } : {}),
                  },
                },
                "sail",
              ).url,
            } as const);
      update(patch);
      if (behaviour.onStart) behaviour.onStart(request, taskId);
      else if (!behaviour.fail || behaviour.headless) s.tasks.move(taskId, { status: "in_progress" }, "agent");
      if (behaviour.fail) return Promise.reject(new Error(behaviour.fail));
      return (behaviour.working ?? Promise.resolve()).then(() => ({ ...patch, result: null }));
    },
  };
  // Placed as Cortex places it: a start hands the task to the machine its project runs on, which the test's machine
  // can always take. The fake runner stands in for the hand-over and the start sent with it.
  const noMachine = { machine: null, wait: { reason: "no-machine", detail: "" } } as const;
  let workGoes: WorkMachine = noMachine;
  const engine = createSailEngine({
    services: () => h.services,
    bus: h.bus,
    runner,
    placement: cloudPlacement(() => true, {
      services: () => h.services,
      workMachine: () => workGoes,
      taskWorkMachine: () => workGoes,
    }),
    boardUrl: () => "http://127.0.0.1:5317",
    debounceMs: 5,
    tickMs: 1_000_000,
    log: { warn: () => {} },
    ...(opts.now ? { now: opts.now } : {}),
  });
  engines.push(engine);
  const repos = createRepos(h.db);
  const machine = s.fleet.add({
    instanceId: "engine-1",
    name: "engine",
    routes: [{ kind: "socket", deviceId: "d-1" }],
  });
  if (opts.sendsWork) workGoes = { machine: { id: machine.id, name: machine.name }, wait: null };
  /** How many tasks the machine starts at once: Cortex starts as many as it has room for. */
  const machineCap = (maxConcurrent: number) => s.sail.setMachineLimits(machine.id, { maxConcurrent });
  const project = projectOnMachine(s, machine.id, "Alpha", "github.com/acme/app");
  const task = (title: string, extra: { sail?: boolean | null; blockedBy?: string[]; noPlan?: boolean } = {}) =>
    ownersTask(s, {
      projectId: project.id,
      title,
      ...(extra.noPlan ? {} : { plan }),
      sail: extra.sail === undefined ? true : extra.sail,
      blockedBy: extra.blockedBy ?? [],
    });
  const pass = async () => {
    await engine.pass();
    await engine.idle();
  };
  /** What T3's poll would report for the task's thread, asked after everything so far. */
  const thread = (
    taskId: string,
    status: "working" | "waiting" | "input" | "approval" | "idle" | "done",
    flags: { archived?: boolean; settled?: boolean } = {},
  ) => {
    const link = s.tasks.detail(taskId).links.find((l) => l.kind === "t3_thread")!;
    nextMillisecond();
    s.links.setSnapshot(link.id, { title: "T", status, ...flags, lastActivityAt: new Date().toISOString() });
  };
  const runs = (): SailRun[] => s.sail.runsForProject(project.id);
  const turnOn = (config?: Record<string, unknown>) =>
    s.sail.setScope("project", project.id, SAIL_START_PLANNED, { mode: "on", ...(config ? { config } : {}) });
  return {
    ...h,
    s,
    behaviour,
    requests,
    engine,
    machine,
    project,
    machineCap,
    task,
    pass,
    runs,
    turnOn,
    thread,
  };
}

describe("start planned tasks: eligibility", () => {
  it("starts a flagged Planned task with a plan, with the work hand-off prompt and the task's tier", async () => {
    const { s, task, pass, runs, requests, turnOn } = setup();
    const t = task("Flagged");
    s.tasks.update(t.id, { suggestedModel: { tier: "deep", reason: "risky" } }, "user");
    turnOn();
    await pass();
    expect(requests).toHaveLength(1);
    const request = requests[0]!;
    expect(request.operation).toBe("taskRun");
    expect(request.label).toBe("Start planned");
    expect(request.prompt).toContain(`Let's work on #${t.number} "Flagged"`);
    expect(request.prompt).toContain(`get_task("${t.id}")`);
    expect(request.prompt).toContain("http://127.0.0.1:5317/?task=");
    expect(request.prompt).toContain("nobody is watching");
    expect(request.workspace).toBeUndefined();
    expect(runs()).toMatchObject([
      { taskId: t.id, status: "succeeded", needsAttention: false, summary: `Started #${t.number} in T3 Code` },
    ]);
  });

  it("leaves tasks flagged Default or Off, without a plan, blocked, archived, in another status, and epics", async () => {
    const { s, task, pass, runs, turnOn, project } = setup();
    task("Default", { sail: null });
    task("Off", { sail: false });
    task("No plan", { noPlan: true });
    const blocker = task("Blocker", { sail: false });
    task("Blocked", { blockedBy: [blocker.id] });
    const archived = task("Archived");
    s.tasks.update(archived.id, { archived: true }, "user");
    const inProgress = task("In progress");
    s.tasks.move(inProgress.id, { status: "in_progress" }, "agent");
    ownersTask(s, { projectId: project.id, title: "Epic", kind: "epic" });
    turnOn();
    await pass();
    expect(runs()).toEqual([]);
  });

  it("never starts a manual task", async () => {
    const { s, task, pass, runs, turnOn } = setup();
    const manual = task("Manual");
    s.tasks.update(manual.id, { manual: true }, "user");
    turnOn();
    await pass();
    expect(runs()).toEqual([]);
    // Turning it manual cleared its flag; the rule refuses it even if one were left.
    expect(notStartable({ ...s.tasks.summary(manual.id), sail: true })).toBe("it's a manual task");
  });

  it("starts the Planned tasks their machine already holds, each counted once, and keeps one it doesn't hold waiting", async () => {
    // Held and still in Planned: an earlier start handed the task over and then failed before its agent moved it.
    for (const cap of [1, 2]) {
      const { machineCap, machine, s, task, pass, requests, turnOn } = setup();
      const held = Array.from({ length: cap }, (_, n) => task(`Held ${n}`));
      task("Not held");
      for (const t of held) asOwner(() => s.holds.place(t.id, machine.id, "user"));
      turnOn();
      machineCap(cap);
      await pass();
      expect(
        requests.map((r) => r.run.taskId),
        `started at a cap of ${cap}`,
      ).toEqual(held.map((t) => t.id));
    }
  });

  it("starts a task once its last blocker is Done", async () => {
    const { s, task, pass, runs, turnOn } = setup();
    const blocker = task("Blocker", { sail: false });
    const dependent = task("Dependent", { blockedBy: [blocker.id] });
    turnOn();
    await pass();
    expect(runs()).toEqual([]);
    s.tasks.move(blocker.id, { status: "done" }, "agent");
    await pass();
    expect(runs()).toMatchObject([{ taskId: dependent.id, status: "succeeded" }]);
  });

  it("starts tasks in board order, as many as the cap allows", async () => {
    const { machineCap, s, task, engine, pass, requests, turnOn, thread } = setup();
    const a = task("A");
    const b = task("B");
    const c = task("C");
    // Drag C to the top of Planned.
    s.tasks.move(c.id, { status: "planned", beforeId: a.id }, "user");
    turnOn();
    machineCap(2);
    await engine.pass();
    expect(requests.map((r) => r.run.taskId)).toEqual([c.id, a.id]);
    await engine.idle();
    // Both threads are still working (as far as T3 has said): no room yet.
    await pass();
    expect(requests).toHaveLength(2);
    thread(c.id, "idle");
    await pass();
    expect(requests.map((r) => r.run.taskId)).toEqual([c.id, a.id, b.id]);
  });
});

describe("start planned tasks: agent settings", () => {
  it("runs with the automation's settings, then the board's agent defaults, then the built-in ones", async () => {
    const { machineCap, s, task, pass, requests, turnOn, project } = setup();
    machineCap(10);
    // Built-in: nothing set anywhere.
    turnOn();
    task("One");
    await pass();
    expect(requests[0]!.options).toMatchObject({
      runner: "auto",
      timeoutMinutes: 60,
      t3Access: "default",
    });

    // The board's defaults, from Agent controls.
    s.sail.updateEngine({ agentDefaults: { runner: "headless" } });
    task("Two");
    await pass();
    expect(requests[1]!.options).toMatchObject({ runner: "headless", timeoutMinutes: 60 });

    // The automation's own: the board scope, then the project's, over the board's defaults.
    s.sail.setScope("board", null, SAIL_START_PLANNED, { config: { timeoutMinutes: 30 } });
    turnOn({ t3Access: "full-access" });
    task("Three");
    await pass();
    expect(requests[2]!.options).toMatchObject({ runner: "headless", t3Access: "full-access", timeoutMinutes: 30 });

    // What the settings page shows: the board's defaults as the defaults, and the merged config as effective.
    const overview = s.sail.overview().automations.find((a) => a.key === SAIL_START_PLANNED)!;
    expect(overview.defaults).toMatchObject({ runner: "headless", timeoutMinutes: 60 });
    const entry = s.sail.scope("project", project.id).find((e) => e.automation === SAIL_START_PLANNED)!;
    expect(entry.effectiveConfig).toMatchObject({ runner: "headless", t3Access: "full-access", timeoutMinutes: 30 });
  });
});

describe("start planned tasks: preview", () => {
  it("records tasks in a Preview epic without taking the room a live task needs", async () => {
    const { s, task, pass, requests, runs, turnOn } = setup();
    const previewed = task("Previewed");
    const epic = s.tasks.createEpic({ projectId: previewed.projectId, title: "Trial" }, [previewed.id], "user");
    // Ahead of the live task in board order, so slicing them together would give it the only slot.
    s.tasks.update(previewed.id, { priority: true }, "user");
    const live = task("Live");
    turnOn();
    s.sail.setScope("epic", epic.id, SAIL_START_PLANNED, { mode: "preview" }, epic.projectId);
    await pass();
    expect(requests.map((r) => r.run.taskId)).toEqual([live.id]);
    expect(runs().find((r) => r.taskId === previewed.id)).toMatchObject({ dryRun: true, status: "skipped" });
  });

  it("gives no room to a task the engine would drop: outside an epic that is on, in a project that is off", async () => {
    const { machine, s, task, pass, requests, project } = setup();
    const beta = projectOnMachine(s, machine.id, "Beta", "github.com/acme/beta");
    const inEpic = task("In the epic");
    const epic = s.tasks.createEpic({ projectId: project.id, title: "On" }, [inEpic.id], "user");
    // Ahead of everything, in a project that is off: it must not take the only slot.
    const outside = task("Outside the epic");
    s.tasks.update(outside.id, { priority: true }, "user");
    const live = ownersTask(s, { projectId: beta.id, title: "Live", plan, sail: true });
    s.sail.setScope("epic", epic.id, SAIL_START_PLANNED, { mode: "preview" }, project.id);
    s.sail.setScope("project", beta.id, SAIL_START_PLANNED, { mode: "on" });
    await pass();
    expect(requests.map((r) => r.run.taskId)).toEqual([live.id]);
  });
});

describe("start planned tasks: waiting for T3 Code", () => {
  it("tells the runner to stop waiting once the task isn't startable, and then skips the run instead of flagging it", async () => {
    const { task, pass, runs, requests, behaviour, turnOn } = setup();
    behaviour.abandon = true;
    const t = task("Started by hand");
    turnOn();
    await pass();
    expect(requests).toHaveLength(1);
    expect(runs()).toMatchObject([
      {
        taskId: t.id,
        status: "skipped",
        needsAttention: false,
        summary: `Skipped #${t.number}: it changed while waiting for T3 Code`,
      },
    ]);
  });
});

describe("start planned tasks: limits", () => {
  it("holds the next task while an agent run is going", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    const { task, engine, requests, turnOn, behaviour } = setup();
    // A slow agent: it leaves the task in Planned while it works, so the run stays active.
    behaviour.onStart = () => {};
    task("A");
    task("B");
    turnOn();
    await engine.pass();
    expect(requests).toHaveLength(1);
    await engine.pass();
    expect(requests).toHaveLength(1);
  });

  it("holds the next task while the first one's T3 thread is still working, and frees the slot when it goes idle", async () => {
    const { s, task, pass, requests, turnOn, thread } = setup();
    const a = task("A");
    const b = task("B");
    turnOn();
    await pass();
    expect(requests.map((r) => r.run.taskId)).toEqual([a.id]);
    expect(s.tasks.summary(a.id).status).toBe("in_progress");
    // The run is over (the thread started), but T3's poll hasn't reported on the thread yet: it still counts.
    await pass();
    for (const status of ["working", "waiting", "input", "approval"] as const) {
      thread(a.id, status);
      await pass();
      expect(requests).toHaveLength(1);
    }
    thread(a.id, "idle");
    await pass();
    expect(requests.map((r) => r.run.taskId)).toEqual([a.id, b.id]);
  });

  it("runs a Mockup first task in one thread: it stops for the pick, frees its slot, and goes to Review once", async () => {
    const { s, machine, behaviour, task, pass, requests, turnOn, thread } = setup();
    s.settings.update({ autoReview: true });
    // The agent's calls come through the machine it runs on, which is what the approval goes by.
    const asAgent = <T>(call: () => T): T => asRequester(s.machineTrust.requester(s.fleet.get(machine.id)), call);
    behaviour.onStart = (_, taskId) => void asAgent(() => s.tasks.move(taskId, { status: "in_progress" }, "agent"));
    const { id } = task("Redesign the menu", { noPlan: true });
    const mockup = { phases: [{ title: "Mockup", steps: [{ title: "Draw three versions" }, { title: PICK_STEP }] }] };
    asOwner(() => {
      s.plans.setPlan(id, { ...mockup, context: "Build: outlined only" }, "user");
      s.tasks.update(id, checkFlags("mockup_first"), "user");
      s.tasks.move(id, { status: "planned" }, "user");
    });
    const next = task("Next");
    turnOn();
    await pass();
    expect(requests.map((r) => r.run.taskId)).toEqual([id]);
    expect(requests[0]!.prompt).toContain(MOCKUP_FIRST_WORK);
    expect(requests[0]!.prompt).toContain(MOCKUP_FIRST_UNATTENDED);

    // The agent shows the mockup and stops. The task stays where it is, and the next one gets the slot.
    const step = (ref: string) => s.plans.resolveStepId(id, ref);
    asAgent(() => {
      s.plans.updateStep(step("1.1"), { status: "done" }, "agent");
      s.plans.updateStep(step("1.2"), { status: "blocked", notes: "Which one?" }, "agent");
      s.attention.request(id, "Pick a version: https://example.com/mockup", "agent");
    });
    thread(id, "idle");
    await pass();
    expect(requests.map((r) => r.run.taskId)).toEqual([id, next.id]);
    expect(s.tasks.detail(id)).toMatchObject({ status: "in_progress", reviews: [] });
    expect(orchestrateNeedsLooking(s.tasks.summary(id))).toBe(false);
    // Dismissing the request isn't picking.
    s.attention.clear(id, "user");
    expect(orchestrateNeedsLooking(s.tasks.summary(id))).toBe(false);

    // The pick is made: the build is added to the plan of a task that has started, which takes no approval back.
    asAgent(() => {
      s.plans.updateStep(step("1.2"), { status: "done" }, "agent");
      s.tasks.update(id, { planContext: "Picked: version B" }, "agent");
      const phase = s.plans.addPhase(id, "Build", "agent");
      s.plans.addSteps(phase.id, [{ title: "Build version B" }], "agent");
    });
    expect(isUnapproved(s.tasks.summary(id))).toBe(false);
    expect(orchestrateNeedsLooking(s.tasks.summary(id))).toBe(true);
    await pass();
    // Nobody starts a second thread for the build.
    expect(requests.filter((r) => r.run.taskId === id)).toHaveLength(1);
    expect(s.tasks.detail(id).reviews).toEqual([]);

    asAgent(() => {
      s.plans.updateStep(step("2.1"), { status: "done" }, "agent");
      s.tasks.move(id, { status: "review" }, "agent");
    });
    expect(s.tasks.detail(id).reviews).toHaveLength(1);
    // The user looks again before it merges.
    expect(checkChoice(s.tasks.summary(id))).toBe("mockup_first");
    expect(s.tasks.summary(id).autoMerge).not.toBe(true);
  });

  it("keeps an agent's slot while its thread works on an open task, and frees it once either is over", async () => {
    const { machineCap, machine, s, task, pass, requests, turnOn, thread } = setup();
    const a = task("A");
    const b = task("B");
    turnOn();
    machineCap(1);
    await pass();
    const taken = () => machineWorkingAgents(s, machine.id, new Date());
    thread(a.id, "working");
    for (const status of ["in_progress", "planned", "review"] as const) {
      s.tasks.move(a.id, { status }, "agent");
      expect(taken(), `its task is in ${status}`).toBe(1);
    }
    thread(a.id, "working", { archived: true });
    expect(taken(), "its thread is archived").toBe(0);
    thread(a.id, "input", { settled: true });
    expect(taken(), "its thread is settled").toBe(0);
    thread(a.id, "working");
    // Nothing stops the agent of a task turned manual.
    s.tasks.update(a.id, { manual: true }, "user");
    expect(taken(), "its task is manual now").toBe(1);
    await pass();
    expect(requests.map((r) => r.run.taskId)).toEqual([a.id]);
    // The hold outlives Done while the thread works (sync.ts' stillWorking), but the slot is free.
    s.tasks.move(a.id, { status: "done" }, "agent");
    expect(s.holds.get(a.id)?.machineId).toBe(machine.id);
    expect(taken(), "its task is Done").toBe(0);
    await pass();
    expect(requests.map((r) => r.run.taskId)).toEqual([a.id, b.id]);
  });

  it("starts as many as the machine's own limit, the one for every machine without it, and all of them in Preview", async () => {
    const { machineCap, machine, s, task, pass, requests, runs, turnOn, thread, project } = setup();
    s.sail.updateEngine({ maxConcurrent: 5 });
    const tasks = Array.from({ length: 8 }, (_, n) => task(`Task ${n}`));
    turnOn();
    machineCap(2);
    await pass();
    await pass();
    expect(requests, "the machine's own limit").toHaveLength(2);
    s.sail.setMachineLimits(machine.id, { reset: true });
    await pass();
    await pass();
    expect(requests, "the limit for every machine").toHaveLength(5);
    thread(tasks[0]!.id, "idle");
    await pass();
    expect(requests, "one slot came free").toHaveLength(6);
    s.sail.setScope("project", project.id, SAIL_START_PLANNED, { mode: "preview" });
    await pass();
    expect(requests, "Preview starts nothing").toHaveLength(6);
    expect(runs().filter((r) => r.dryRun)).toHaveLength(2);
  });

  it("frees the slot of an agent that only waits on its open PR, and not while a local round is going or still to come", async () => {
    const { machine, machineCap, s, task, pass, requests, turnOn, thread } = setup();
    const a = task("A");
    const b = task("B");
    turnOn();
    machineCap(1);
    await pass();
    const taken = () => machineWorkingAgents(s, machine.id, new Date());
    const pr = s.links.add(a.id, { value: "https://github.com/acme/app/pull/7" }, "agent");
    const prIs = (state: "open" | "draft") =>
      s.links.setSnapshot(pr.id, {
        state,
        title: "A",
        checks: "pending",
        reviewDecision: null,
        mergeable: "unknown",
        headRef: "feat/a",
        updatedAt: null,
      });
    s.tasks.update(a.id, { autoReview: false }, "user");
    prIs("open");
    thread(a.id, "waiting");
    expect(taken(), "waiting on subagents, its PR opened early").toBe(1);
    s.tasks.move(a.id, { status: "review" }, "agent");
    prIs("draft");
    expect(taken(), "its PR is a draft").toBe(1);
    prIs("open");
    s.reviews.openRound(a.id, { trigger: "manual", actor: "user" });
    expect(taken(), "a local round is open").toBe(1);
    s.reviews.submit(a.id, { findings: [{ severity: "major", title: "Off by one" }] }, "reviewer");
    s.reviews.resolveFinding(a.id, "R1.1", { status: "fixed" }, "agent");
    expect(s.tasks.summary(a.id).review).toMatchObject({ state: "fixed", round: 1 });
    // The round was asked for by hand: only with auto-review on does the board open the next one.
    s.tasks.update(a.id, { autoReview: true }, "user");
    expect(taken(), "the board opens another round").toBe(1);
    s.tasks.update(a.id, { autoReview: false }, "user");
    for (const status of ["working", "input", "approval"] as const) {
      thread(a.id, status);
      expect(taken(), `its thread says ${status}`).toBe(1);
    }
    await pass();
    expect(requests.map((r) => r.run.taskId)).toEqual([a.id]);
    thread(a.id, "waiting");
    expect(taken(), "only its PR to wait for").toBe(0);
    await pass();
    expect(requests.map((r) => r.run.taskId)).toEqual([a.id, b.id]);
  });

  it("counts a started thread past its failed grace period, whatever the poll at its launch said, until it is idle", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    const { s, task, engine, requests, runs, turnOn, behaviour, thread } = setup();
    const a = task("A");
    task("B");
    turnOn({ graceMinutes: 1 });
    // T3's poll right after the launch finds a thread that hasn't run yet.
    behaviour.onStart = (_request, id) => thread(id, "idle");
    const first = engine.pass();
    await vi.advanceTimersByTimeAsync(60_000 + START_POLL_MS);
    await first;
    await engine.idle();
    expect(runs()).toMatchObject([{ status: "failed" }]);
    expect(s.tasks.summary(a.id).status).toBe("planned");
    await engine.pass();
    expect(requests, "nothing heard of the thread since its launch").toHaveLength(1);
    thread(a.id, "approval");
    await engine.pass();
    expect(requests, "its thread waits for approval").toHaveLength(1);
    s.tasks.move(a.id, { status: "in_progress" }, "agent");
    thread(a.id, "working");
    await engine.pass();
    expect(requests, "its agent got going late").toHaveLength(1);
    thread(a.id, "idle");
    await engine.pass();
    expect(requests).toHaveLength(2);
  });
});

describe("start planned tasks: one attempt per entry into Planned", () => {
  it("doesn't start a task again once it has a run, but does when it re-enters Planned", async () => {
    const { machineCap, s, task, pass, requests, turnOn, behaviour, thread } = setup();
    const t = task("Flagged");
    // Room for two: back in Planned, the task its machine still holds counts as one waiting to start there
    // (machineTaken), which takes the one slot its own start needs.
    machineCap(2);
    behaviour.onStart = (_r, id) => {
      s.tasks.move(id, { status: "in_progress" }, "agent");
    };
    turnOn();
    await pass();
    await pass();
    expect(requests).toHaveLength(1);
    // Its thread finished; the user sends the task back to Planned.
    thread(t.id, "idle");
    s.tasks.move(t.id, { status: "planned" }, "user");
    await pass();
    expect(requests).toHaveLength(2);
  });

  it("starts no second agent while the first start's thread still works, and does once it is done", async () => {
    const { machineCap, s, task, pass, requests, turnOn, thread } = setup();
    const t = task("Flagged");
    machineCap(3);
    turnOn();
    await pass();
    expect(requests).toHaveLength(1);
    thread(t.id, "working");
    // Sent back to Planned while its agent is still at it: its start ended once the thread was up.
    s.tasks.move(t.id, { status: "planned" }, "user");
    await pass();
    expect(requests).toHaveLength(1);
    // The same entry is tried once the agent is done.
    thread(t.id, "idle");
    await pass();
    expect(requests).toHaveLength(2);
  });

  it("starts no second agent while any earlier start of the task may still be at work, and starts it once none is", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { machineCap, s, task, pass, requests, turnOn, thread, behaviour } = setup({ behaviour: { remote: true } });
    const t = task("Flagged");
    const reenter = () => {
      for (const status of ["in_progress", "planned"] as const) {
        vi.setSystemTime(Date.now() + 1_000);
        s.tasks.move(t.id, { status }, "user");
      }
    };
    machineCap(3);
    turnOn();
    await pass();
    thread(t.id, "working");
    reenter();
    // Its machine reports only changes, so an old "working" still stands.
    vi.setSystemTime(Date.now() + 15 * 60_000);
    await pass();
    expect(requests, "its thread was last heard of working").toHaveLength(1);

    thread(t.id, "idle");
    behaviour.whileWaiting = (id) => thread(id, "working");
    await pass();
    delete behaviour.whileWaiting;
    await pass();
    expect(requests, "its thread went back to work while the next start waited").toHaveLength(2);

    // That entry was given back, so the thread going idle starts it. This start fails before any thread is up.
    thread(t.id, "idle");
    behaviour.fail = "T3 isn't connected";
    await pass();
    delete behaviour.fail;
    expect(requests, "the entry is given back").toHaveLength(3);
    thread(t.id, "working");
    reenter();
    await pass();
    expect(requests, "the first thread works, past a later start that launched nothing").toHaveLength(3);

    thread(t.id, "idle");
    const record = (key: string, dryRun: boolean) =>
      s.sail.record({
        automation: SAIL_START_PLANNED,
        candidate: { dedupeKey: `start:${t.id}:${key}`, summary: "Start", taskId: t.id },
        dryRun,
      })!;
    const going = record("earlier", false);
    s.sail.start(going.id);
    for (let i = 0; i < 25; i++) record(`dry-${i}`, true);
    await pass();
    expect(requests, "a headless start is going, behind a stretch of dry runs").toHaveLength(3);
    s.sail.finish(going.id, {});
    await pass();
    expect(requests).toHaveLength(4);
  });

  it("never retries a failed start, flags the task and notifies, until the task re-enters Planned", async () => {
    const { machineCap, s, task, pass, runs, requests, turnOn, behaviour } = setup({
      behaviour: { fail: "T3 isn't connected" },
    });
    const t = task("Flagged");
    // Room for two: back in Planned, the task its machine still holds counts as one waiting to start there
    // (machineTaken), which takes the one slot its own start needs.
    machineCap(2);
    turnOn();
    await pass();
    await pass();
    expect(requests).toHaveLength(1);
    expect(runs()).toMatchObject([
      {
        status: "failed",
        needsAttention: true,
        error: "Sail couldn't start this task: T3 isn't connected",
      },
    ]);
    expect(s.tasks.summary(t.id).attention).toContainEqual(
      expect.objectContaining({
        kind: "sail",
        severity: "warning",
        message: "Sail couldn't start this task: T3 isn't connected",
      }),
    );
    expect(s.notifications.list().items.filter((n) => n.taskId === t.id)).toHaveLength(1);

    // Moving it out clears the flag; moving it back in is a new entry, so it is tried again.
    s.tasks.move(t.id, { status: "backlog" }, "user");
    expect(s.tasks.summary(t.id).attention.map((a) => a.kind)).not.toContain("sail");
    delete behaviour.fail;
    s.tasks.move(t.id, { status: "planned" }, "user");
    await pass();
    expect(requests).toHaveLength(2);
    expect(s.tasks.summary(t.id).status).toBe("in_progress");
  });

  it("starts a task from its target branch, its own before its project's, whatever Start from says", async () => {
    for (const [own, expected] of [
      ["release/2.1", "release/2.1"],
      [null, "develop"],
    ] as const) {
      const { s, task, pass, requests, turnOn } = setup();
      const t = task("Flagged");
      s.projects.update(t.projectId, { targetBranch: "develop" });
      asOwner(() => s.tasks.update(t.id, { targetBranch: own }, "user"));
      turnOn({ baseRef: "feat/sail" });
      await pass();
      expect(requests[0]?.workspace).toEqual({ prBase: expected });
      expect(requests[0]?.prompt).toContain(`gh pr create --base ${expected}`);
    }
  });

  it("starts a task of an integration epic from the epic's branch, whatever Start from says", async () => {
    const { s, task, pass, requests, turnOn } = setup();
    const t = task("Flagged");
    const epic = s.tasks.createEpic({ projectId: t.projectId, title: "Checkout" }, [t.id], "user");
    asOwner(() => s.tasks.setDelivery(epic.id, "integration", "epic/9-checkout", "user"));
    turnOn({ baseRef: "feat/sail" });
    await pass();
    expect(requests[0]?.workspace).toEqual({ prBase: "epic/9-checkout" });
    expect(requests[0]?.prompt).toContain("gh pr create --base epic/9-checkout");
  });
});

describe("start planned tasks: skipped when no longer eligible", () => {
  it("skips a task whose flag was switched off between the check and the action", async () => {
    const { s, task, turnOn } = setup();
    const t = task("Flagged");
    turnOn();
    const [candidate] = await startPlanned.check({
      services: s,
      engine: s.sail.engine(),
      now: new Date(),
      projects: s.projects.list().map((project) => ({ project, config: startPlanned.defaults, dryRun: false })),
      board: null,
      dryRun: false,
      // As Cortex asks: the start hands the task to the machine it runs on.
      handsOver: () => true,
      handsOverByRoom: true,
    });
    s.tasks.update(t.id, { sail: false }, "user");
    const result = await startPlanned.act(candidate!, {
      services: s,
      runner: { start: () => Promise.reject(new Error("must not run")) },
      gitHosts: NO_GIT_HOSTS,
      baseMergeCheck: NO_BASE_MERGE_CHECK,
      engine: s.sail.engine(),
      boardUrl: "http://127.0.0.1:5317",
      config: startPlanned.defaults,
      run: { taskId: t.id } as SailRun,
      actor: "sail",
      update: () => {},
    });
    // Given back: turned on again, the same entry into Planned is started.
    expect(result).toMatchObject({ status: "skipped", release: true });
  });
});

describe("start planned tasks: another agent run of the task", () => {
  it("counts a run kept from before runs recorded what they start, unless a built-in that starts none made it", () => {
    const { s, db, task } = setup({ alsoBuiltIn: [autoArchive] });
    const t = task("Build");
    const shell = asOwner(() =>
      s.customAutomations.create({
        name: "Was an agent",
        trigger: { kind: "schedule", schedule: { kind: "hourly", everyHours: 1 } },
        filters: { labels: [], excludeLabels: [] },
        action: CustomAction.parse({ kind: "shell", command: "echo hello" }),
      } as never),
    );
    let n = 0;
    /** A running run of `automation` on the task, as one recorded before migration 105 reads. */
    const kept = (automation: string) => {
      const run = s.sail.start(
        s.sail.record({
          automation,
          candidate: { dedupeKey: `kept:${++n}`, summary: "Kept", taskId: t.id, projectId: t.projectId },
          dryRun: false,
        })!.id,
      );
      db.prepare("UPDATE sail_runs SET starts_agent = NULL WHERE id = ?").run(run.id);
      return run;
    };
    const archiving = kept(SAIL_AUTO_ARCHIVE);
    expect(liveAgent(s, t.id)).toBeNull();
    s.sail.finish(archiving.id, { status: "succeeded", summary: "Done" });
    // A custom automation reads as a shell command now, but may have been an agent when its run began.
    kept(customAutomationKey(shell.id));
    expect(liveAgent(s, t.id)).toMatch(/still going/);
  });
});

describe("start planned tasks: the chat a task was planned in", () => {
  const SESSION = "0a1b2c3d-1111-4222-8333-444455556666";
  /** A flagged task planned in Codex in T3 Code, which links its thread and its own session, five minutes ago. */
  function planned() {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-03T10:00:00.000Z"));
    const t = setup();
    const { s } = t;
    const task = t.task("Build");
    const thread = s.links.add(task.id, { t3Thread: { environmentId: "env-1", threadId: "planning" } }, "codex");
    const session = s.links.add(
      task.id,
      { agentSession: { harness: "codex", sessionId: SESSION, cwd: "/work" } },
      "codex",
    );
    t.turnOn();
    /** What the two polls say of the chat later on. */
    const chat = (status: "working" | "done", own: "busy" | "idle" | "running") => {
      vi.setSystemTime(Date.now() + 5 * 60_000);
      s.links.setSnapshot(thread.id, { title: "Plan it", status, harness: "codex" });
      s.links.setSnapshot(session.id, { status: own, inApp: true });
    };
    const startable = () => wouldStart(s, s.tasks.summary(task.id));
    return { ...t, planning: task, chat, startable };
  }

  it("holds the task back while it works, for the check, the action, the machine's last check and the room alike", async () => {
    const { s, planning, chat, startable, pass, requests } = planned();
    chat("working", "busy");
    expect(startable()).toBe(false);
    await pass();
    expect(requests).toHaveLength(0);
    // The chat went to work after a check that saw it idle: the start is recorded already.
    const candidate = { dedupeKey: startKey(planning), summary: "Start", taskId: planning.id };
    const run = s.sail.start(s.sail.record({ automation: SAIL_START_PLANNED, candidate, dryRun: false })!.id);
    expect(startRefusalOf(s, run.id)).toMatchObject({ why: expect.stringContaining("still working"), giveBack: true });
    const acted = await startPlanned.act(candidate, { services: s, run } as never);
    expect(acted).toMatchObject({
      status: "skipped",
      release: true,
      summary: expect.stringContaining("still working"),
    });
  });
});

describe("start planned tasks: an abandoned start's entry (sail.md, Start planned tasks)", () => {
  it("is refused at the launch, on a board starting its own, by an agent that went back to work, and given back", async () => {
    const { s, task, pass, runs, requests, behaviour, turnOn } = setup();
    const t = task("Build");
    behaviour.atLaunch = (taskId) => {
      s.links.add(taskId, { t3Thread: { environmentId: "env-1", threadId: "older" } }, "user");
    };
    turnOn();
    await pass();
    expect(runs()).toMatchObject([
      {
        taskId: t.id,
        status: "skipped",
        summary: expect.stringContaining("at work"),
      },
    ]);
    // Given back: once that thread is done, the next pass starts it.
    delete behaviour.atLaunch;
    // A thread read in the very millisecond a run ended counts as from before its end (liveAgentLinks).
    nextMillisecond();
    for (const link of s.tasks.summary(t.id).links) s.links.setSnapshot(link.id, { status: "finished", inApp: false });
    await pass();
    expect(requests).toHaveLength(2);
  });

  it("is refused at the launch when its approval was cancelled meanwhile, and starts once it is approved again", async () => {
    const { s, task, pass, runs, requests, behaviour, turnOn } = setup();
    const t = task("Build");
    behaviour.atLaunch = (id) => {
      asRequester({ kind: "client", id: "non-owner", name: "agent" }, () =>
        s.tasks.update(id, { planContext: "Another way" }, "agent"),
      );
    };
    turnOn();
    await pass();
    const summary = expect.stringContaining("it needs approval");
    expect(runs()).toMatchObject([{ taskId: t.id, status: "skipped", needsAttention: false, summary }]);
    delete behaviour.atLaunch;
    await pass();
    expect(requests, "while it waits for approval").toHaveLength(1);
    asOwner(() => s.approvals.approve(t.id, s.tasks.summary(t.id).gate?.version ?? ""));
    await pass();
    expect(requests).toHaveLength(2);
    expect(s.tasks.summary(t.id).status).toBe("in_progress");
  });

  it("isn't given back when the launch's answer was lost: a thread nothing links may be at work", async () => {
    const { s, task, pass, runs, requests, behaviour, turnOn } = setup();
    const made = task("Build");
    const lost = new RunAbandonedError("it needs approval", { giveBack: true });
    lost.mayHaveLaunched = true;
    behaviour.refuse = (id) => {
      asOwner(() => s.tasks.update(id, { sail: false }, "user"));
      // The start hears of it by its own check as well.
      expect(requests[0]!.stillWanted?.()).toBe(false);
      return lost;
    };
    turnOn();
    await pass();
    expect(runs()).toMatchObject([{ taskId: made.id, status: "skipped" }]);
    delete behaviour.refuse;
    asOwner(() => s.tasks.update(made.id, { sail: true }, "user"));
    await pass();
    expect(requests).toHaveLength(1);
  });

  it("is refused at the launch when Start planned was switched off meanwhile, and not given back", async () => {
    const { s, project, task, pass, runs, requests, behaviour, turnOn } = setup();
    const t = task("Build");
    behaviour.atLaunch = () =>
      s.sail.setScope("project", project.id, SAIL_START_PLANNED, {
        mode: "off",
      });
    turnOn();
    await pass();
    expect(runs()).toMatchObject([
      {
        taskId: t.id,
        status: "skipped",
        summary: expect.stringContaining("off"),
      },
    ]);
    delete behaviour.atLaunch;
    turnOn();
    await pass();
    expect(requests).toHaveLength(1);
  });
});

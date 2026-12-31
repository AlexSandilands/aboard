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

/**
 * Moves the clock on, real or fake, so what is read next is read after the last run ended: a thread read in the very
 * millisecond a run ended counts as from before its end (liveAgentLinks), which a fast pass would otherwise hit.
 */
function nextMillisecond() {
  const now = Date.now();
  if (vi.isFakeTimers()) vi.setSystemTime(now + 1);
  else while (Date.now() <= now);
}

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

  it("starts a task a machine holds that is still in Planned, since its run goes to that machine", () => {
    const { s, task } = setup();
    const held = { ...s.tasks.summary(task("Held").id), sail: true };
    const hold = { machineId: "m", machineName: "engine", since: new Date().toISOString() };
    // A start that handed it over and then failed before the agent moved it: the next one goes to the machine again.
    expect(notStartable({ ...held, hold })).toBeNull();
    expect(notStartable({ ...held, hold, status: "in_progress" })).toBe("it's no longer in Planned");
  });

  it("starts a held Planned task on a machine with room for one: it is counted waiting there, not twice", async () => {
    const { machineCap, machine, s, task, pass, requests, turnOn } = setup();
    const a = task("A");
    task("B");
    asOwner(() => s.holds.place(a.id, machine.id, "user"));
    turnOn();
    machineCap(1);
    await pass();
    expect(requests.map((r) => r.run.taskId)).toEqual([a.id]);
  });

  it("starts two held Planned tasks at a cap of two, and keeps a third, unheld one waiting", async () => {
    const { machineCap, machine, s, task, pass, requests, turnOn } = setup();
    const a = task("A");
    const b = task("B");
    task("C");
    asOwner(() => s.holds.place(a.id, machine.id, "user"));
    asOwner(() => s.holds.place(b.id, machine.id, "user"));
    turnOn();
    machineCap(2);
    await pass();
    expect(requests.map((r) => r.run.taskId)).toEqual([a.id, b.id]);
  });

  it("leaves a flagged task in a project with no repository, instead of failing a run for it", async () => {
    const { s, pass, runs, requests, project } = setup();
    const general = s.projects.create({ title: "General" });
    ownersTask(s, { projectId: general.id, title: "Update the deck", plan, sail: true });
    s.sail.setScope("project", general.id, SAIL_START_PLANNED, { mode: "on" });
    await pass();
    expect(requests).toEqual([]);
    expect(runs()).toEqual([]);
    expect(s.sail.runsForProject(general.id)).toEqual([]);
    expect(project.repository).not.toBeNull();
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

describe("start planned tasks: priority", () => {
  it("starts priority tasks first, whatever their project or position", async () => {
    const { machine, machineCap, s, task, engine, project, requests, turnOn } = setup();
    const beta = projectOnMachine(s, machine.id, "Beta", "github.com/acme/beta");
    const a = task("A");
    const b = task("B");
    const urgent = ownersTask(s, { projectId: beta.id, title: "Urgent", plan, sail: true, priority: true });
    const c = task("C");
    s.tasks.update(c.id, { priority: true }, "user");
    turnOn();
    s.sail.setScope("project", beta.id, SAIL_START_PLANNED, { mode: "on" });
    machineCap(3);
    await engine.pass();
    expect(requests.map((r) => r.run.taskId)).toEqual([c.id, urgent.id, a.id]);
    expect(requests.map((r) => r.run.taskId)).not.toContain(b.id);
    expect(project.id).not.toBe(beta.id);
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

  it("frees a machine's slot once its task is Done, though the machine still holds it while the thread works", async () => {
    const { machineCap, machine, s, task, pass, requests, turnOn, thread } = setup();
    const a = task("A");
    turnOn();
    machineCap(1);
    await pass();
    expect(requests.map((r) => r.run.taskId)).toEqual([a.id]);
    thread(a.id, "working");
    s.tasks.move(a.id, { status: "done" }, "agent");
    // The hold outlives Done while the thread works (sync.ts' stillWorking), but the slot is free.
    expect(s.holds.get(a.id)?.machineId).toBe(machine.id);
    expect(machineWorkingAgents(s, machine.id, new Date())).toBe(0);
    const b = task("B");
    await pass();
    expect(requests.map((r) => r.run.taskId)).toEqual([a.id, b.id]);
  });

  it("counts a machine's working thread against its slots while the task is open", async () => {
    const { machineCap, machine, s, task, pass, turnOn, thread } = setup();
    const a = task("A");
    turnOn();
    machineCap(1);
    await pass();
    thread(a.id, "working");
    for (const status of ["in_progress", "review", "planned"] as const) {
      s.tasks.move(a.id, { status }, "agent");
      expect(machineWorkingAgents(s, machine.id, new Date())).toBe(1);
    }
  });

  it("starts as many as the machine's own limit allows, under or over the one for every machine", async () => {
    const { machineCap, machine, s, task, pass, requests, turnOn, thread } = setup();
    s.sail.updateEngine({ maxConcurrent: 5 });
    const tasks = Array.from({ length: 8 }, (_, n) => task(`Task ${n}`));
    turnOn();
    machineCap(2);
    await pass();
    await pass();
    expect(requests).toHaveLength(2);
    // Without its own number it goes by the one for every machine.
    s.sail.setMachineLimits(machine.id, { reset: true });
    await pass();
    await pass();
    expect(requests).toHaveLength(5);
    thread(tasks[0]!.id, "idle");
    await pass();
    expect(requests).toHaveLength(6);
  });

  it("keeps counting a working thread whose task was turned manual", async () => {
    const { s, task, pass, requests, turnOn, thread } = setup();
    const a = task("A");
    const b = task("B");
    turnOn();
    await pass();
    thread(a.id, "working");
    s.tasks.update(a.id, { manual: true }, "user");
    await pass();
    expect(requests.map((r) => r.run.taskId)).toEqual([a.id]);
    thread(a.id, "idle");
    await pass();
    expect(requests.map((r) => r.run.taskId)).toEqual([a.id, b.id]);
  });

  it("frees the slot when the thread is archived or settled, but not while the task is in Review", async () => {
    const { s, task, pass, requests, turnOn, thread } = setup();
    const a = task("A");
    task("B");
    task("C");
    task("D");
    turnOn();
    await pass();
    thread(a.id, "working", { archived: true });
    await pass();
    expect(requests).toHaveLength(2);
    // B's agent is working. Moving the task to Review doesn't free the slot: the agent runs its review loop there.
    const b = requests[1]!.run.taskId!;
    thread(b, "input", { settled: true });
    await pass();
    expect(requests).toHaveLength(3);
    const c = requests[2]!.run.taskId!;
    thread(c, "working");
    s.tasks.move(c, { status: "review" }, "agent");
    await pass();
    expect(requests).toHaveLength(3);
  });

  it("frees the slot of an agent that only waits on its open PR, though its thread still watches it", async () => {
    const { machine, machineCap, s, task, pass, requests, turnOn, thread } = setup();
    const a = task("A");
    const b = task("B");
    turnOn();
    machineCap(1);
    await pass();
    expect(requests.map((r) => r.run.taskId)).toEqual([a.id]);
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
    // At work on subagents with its PR open early: the task isn't in Review.
    prIs("open");
    thread(a.id, "waiting");
    expect(taken()).toBe(1);
    // In Review, but the PR isn't out for review yet, or a local round is still going.
    s.tasks.move(a.id, { status: "review" }, "agent");
    prIs("draft");
    expect(taken()).toBe(1);
    prIs("open");
    s.reviews.openRound(a.id, { trigger: "manual", actor: "agent" });
    expect(taken()).toBe(1);
    await pass();
    expect(requests).toHaveLength(1);
    s.reviews.submit(a.id, { findings: [] }, "reviewer");
    // Working again, or asking the user something, takes it back.
    for (const status of ["working", "input", "approval"] as const) {
      thread(a.id, status);
      expect(taken()).toBe(1);
    }
    thread(a.id, "waiting");
    expect(taken()).toBe(0);
    await pass();
    expect(requests.map((r) => r.run.taskId)).toEqual([a.id, b.id]);
  });

  it("goes by the task's auto-review for whether a waiting agent has another local round to come", async () => {
    const { machine, machineCap, s, task, pass, turnOn, thread } = setup();
    const a = task("A");
    turnOn();
    machineCap(1);
    await pass();
    const taken = () => machineWorkingAgents(s, machine.id, new Date());
    s.tasks.update(a.id, { autoReview: false }, "user");
    s.tasks.move(a.id, { status: "review" }, "agent");
    const pr = s.links.add(a.id, { value: "https://github.com/acme/app/pull/7" }, "agent");
    s.links.setSnapshot(pr.id, {
      state: "open",
      title: "A",
      checks: "pending",
      reviewDecision: null,
      mergeable: "unknown",
      headRef: "feat/a",
      updatedAt: null,
    });
    thread(a.id, "waiting");
    // A review asked for by hand, its finding fixed and rounds left: nobody opens the next one.
    s.reviews.openRound(a.id, { trigger: "manual", actor: "user" });
    expect(taken()).toBe(1);
    s.reviews.submit(a.id, { findings: [{ severity: "major", title: "Off by one" }] }, "reviewer");
    s.reviews.resolveFinding(a.id, "R1.1", { status: "fixed" }, "agent");
    expect(s.tasks.summary(a.id).review).toMatchObject({ state: "fixed", round: 1 });
    expect(taken()).toBe(0);
    // With auto-review on, the next round is the board's to open, and the agent waits for it.
    s.tasks.update(a.id, { autoReview: true }, "user");
    expect(taken()).toBe(1);
  });

  it("doesn't let a failed task at the top of Planned use up the room of the tasks below it", async () => {
    const { s, task, pass, requests, runs, turnOn, behaviour } = setup({ behaviour: { fail: "T3 isn't connected" } });
    const a = task("A");
    const b = task("B");
    turnOn();
    await pass();
    expect(requests.map((r) => r.run.taskId)).toEqual([a.id]);
    delete behaviour.fail;
    await pass();
    expect(requests.map((r) => r.run.taskId)).toEqual([a.id, b.id]);
    expect(runs().filter((r) => r.status === "failed")).toHaveLength(1);
    expect(s.tasks.summary(b.id).status).toBe("in_progress");
  });

  it("doesn't count a task still in its grace period twice", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    const { machineCap, task, engine, requests, turnOn, behaviour } = setup();
    const a = task("A");
    const b = task("B");
    turnOn();
    // A's agent hasn't moved it yet: its run is going and it is still in Planned, at the top of the column.
    behaviour.onStart = () => {};
    await engine.pass();
    expect(requests.map((r) => r.run.taskId)).toEqual([a.id]);
    machineCap(2);
    await engine.pass();
    expect(requests.map((r) => r.run.taskId)).toEqual([a.id, b.id]);
  });

  it("still counts a thread whose agent moved the task after the grace period ended", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    const { s, task, engine, requests, runs, turnOn, behaviour, thread } = setup();
    const a = task("A");
    task("B");
    turnOn({ graceMinutes: 1 });
    behaviour.onStart = () => {};
    const first = engine.pass();
    await vi.advanceTimersByTimeAsync(60_000 + START_POLL_MS);
    await first;
    await engine.idle();
    expect(runs()).toMatchObject([{ status: "failed" }]);
    s.tasks.move(a.id, { status: "in_progress" }, "agent");
    thread(a.id, "working");
    await engine.pass();
    expect(requests).toHaveLength(1);
  });

  it("doesn't take the launch-time poll's idle thread for a finished agent", async () => {
    const { s, task, pass, requests, turnOn, behaviour } = setup();
    task("A");
    task("B");
    turnOn();
    // T3's poll right after the launch finds a thread that hasn't run yet, before the agent has moved the task.
    behaviour.onStart = (_request, id) => {
      const link = s.tasks.detail(id).links.findLast((l) => l.kind === "t3_thread")!;
      s.links.setSnapshot(link.id, { title: "T", status: "idle", lastActivityAt: new Date().toISOString() });
      // The agent takes a moment: the run ends after the snapshot was taken.
      for (const start = Date.now(); Date.now() - start < 5;);
      s.tasks.move(id, { status: "in_progress" }, "agent");
    };
    await pass();
    await pass();
    expect(requests).toHaveLength(1);
  });

  it("holds the cap for a thread that is waiting for approval before it has moved its task", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    const { s, task, engine, requests, runs, turnOn, behaviour, thread } = setup();
    const a = task("A");
    task("B");
    turnOn({ graceMinutes: 1 });
    behaviour.onStart = () => {};
    const first = engine.pass();
    await vi.advanceTimersByTimeAsync(60_000 + START_POLL_MS);
    await first;
    await engine.idle();
    expect(runs()).toMatchObject([{ status: "failed" }]);
    expect(s.tasks.summary(a.id).status).toBe("planned");
    thread(a.id, "approval");
    await engine.pass();
    expect(requests).toHaveLength(1);
    thread(a.id, "idle");
    await engine.pass();
    expect(requests).toHaveLength(2);
  });

  it("stops counting a thread whose snapshot T3 stopped refreshing", async () => {
    let later = 0;
    const { task, pass, requests, turnOn, thread } = setup({ now: () => new Date(Date.now() + later) });
    const a = task("A");
    task("B");
    turnOn();
    await pass();
    thread(a.id, "working");
    later = 5 * 60_000;
    await pass();
    expect(requests).toHaveLength(1);
    later = 11 * 60_000;
    await pass();
    expect(requests).toHaveLength(2);
  });

  it("stops counting a thread T3 never reported on after ten minutes", async () => {
    let later = 0;
    const { task, pass, requests, turnOn } = setup({ now: () => new Date(Date.now() + later) });
    task("A");
    task("B");
    turnOn();
    await pass();
    await pass();
    expect(requests).toHaveLength(1);
    later = 11 * 60_000;
    await pass();
    expect(requests).toHaveLength(2);
  });

  it("counts a larger cap's working threads, and ignores the cap in Preview", async () => {
    const { machineCap, s, task, pass, requests, runs, turnOn, thread, project } = setup();
    const a = task("A");
    task("B");
    task("C");
    turnOn();
    machineCap(2);
    await pass();
    // Both slots go at once: the fake agents start and move their tasks within the pass.
    expect(requests).toHaveLength(2);
    thread(a.id, "working");
    await pass();
    expect(requests).toHaveLength(2);
    s.sail.setScope("project", project.id, SAIL_START_PLANNED, { mode: "preview" });
    await pass();
    expect(runs().filter((r) => r.dryRun)).toHaveLength(1);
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

  it("sees an earlier start's working thread past a later start that launched nothing", async () => {
    const { machineCap, s, task, pass, requests, turnOn, thread, behaviour } = setup();
    const t = task("Flagged");
    machineCap(3);
    turnOn();
    await pass();
    thread(t.id, "idle");
    // Its next entry's start fails before any thread is up.
    behaviour.fail = "T3 isn't connected";
    s.tasks.move(t.id, { status: "in_progress" }, "user");
    s.tasks.move(t.id, { status: "planned" }, "user");
    await pass();
    expect(requests).toHaveLength(2);
    delete behaviour.fail;
    // The first thread is at work again, and the task enters Planned once more.
    thread(t.id, "working");
    s.tasks.move(t.id, { status: "in_progress" }, "user");
    s.tasks.move(t.id, { status: "planned" }, "user");
    await pass();
    await pass();
    expect(requests).toHaveLength(2);
    thread(t.id, "idle");
    await pass();
    expect(requests).toHaveLength(3);
  });

  it("counts a machine's thread busy past ten minutes as at work: the machine reports only changes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { machineCap, s, task, pass, requests, turnOn, thread } = setup({ behaviour: { remote: true } });
    const t = task("Flagged");
    machineCap(3);
    turnOn();
    await pass();
    thread(t.id, "working");
    vi.setSystemTime(Date.now() + 1_000);
    s.tasks.move(t.id, { status: "planned" }, "user");
    vi.setSystemTime(Date.now() + 15 * 60_000);
    await pass();
    expect(requests).toHaveLength(1);
    // The control: once the machine says it is idle, the entry starts.
    thread(t.id, "idle");
    await pass();
    expect(requests).toHaveLength(2);
  });

  it("gives the entry back when the wait ended because an older start's thread went back to work", async () => {
    const { machineCap, s, task, pass, requests, turnOn, thread, behaviour } = setup();
    const t = task("Flagged");
    machineCap(3);
    turnOn();
    await pass();
    thread(t.id, "idle");
    s.tasks.move(t.id, { status: "planned" }, "user");
    behaviour.whileWaiting = (id) => thread(id, "working");
    await pass();
    expect(requests).toHaveLength(2);
    delete behaviour.whileWaiting;
    await pass();
    expect(requests).toHaveLength(2);
    thread(t.id, "idle");
    await pass();
    expect(requests).toHaveLength(3);
  });

  it("sees a start under way however many dry runs came after it", async () => {
    const { machineCap, s, task, pass, requests, turnOn } = setup();
    const t = task("Flagged");
    machineCap(3);
    // An earlier entry's start, its headless agent still at work.
    const going = s.sail.record({
      automation: SAIL_START_PLANNED,
      candidate: { dedupeKey: `start:${t.id}:earlier`, summary: "Start", taskId: t.id },
      dryRun: false,
    })!;
    s.sail.start(going.id);
    // Then a Preview stretch: dry runs of the task, newer than it.
    for (let i = 0; i < 25; i++) {
      s.sail.record({
        automation: SAIL_START_PLANNED,
        candidate: { dedupeKey: `start:${t.id}:dry-${i}`, summary: "Start", taskId: t.id },
        dryRun: true,
      });
    }
    turnOn();
    await pass();
    expect(requests).toEqual([]);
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

  it("keeps what the runner recorded on a failed start", async () => {
    const { task, pass, runs, turnOn } = setup({ behaviour: { fail: "no worktree today", headless: true } });
    // The agent moves the task before it stops, as a headless run that hit its time limit does.
    task("Flagged");
    turnOn();
    await pass();
    expect(runs()).toMatchObject([
      {
        status: "failed",
        needsAttention: true,
        runner: "headless",
        worktreePath: "/wt/1",
        sessionId: "s-1",
        error: "Sail's agent stopped before finishing: no worktree today",
      },
    ]);
  });

  it("says it couldn't start a task whose agent never began", async () => {
    const { task, pass, runs, turnOn } = setup({
      behaviour: { fail: "no worktree today", headless: true, onStart: () => {} },
    });
    task("Flagged");
    turnOn();
    await pass();
    expect(runs()).toMatchObject([
      { status: "failed", worktreePath: "/wt/1", error: "Sail couldn't start this task: no worktree today" },
    ]);
  });

  it("fails a headless run that ended with the task still in Planned without waiting out the grace period", async () => {
    const { task, pass, runs, turnOn } = setup({ behaviour: { headless: true, onStart: () => {} } });
    const t = task("Flagged");
    turnOn();
    // No fake timers: the run ends at once, or the test times out waiting.
    await pass();
    expect(runs()).toMatchObject([
      {
        status: "failed",
        needsAttention: true,
        runner: "headless",
        error: `Sail couldn't start this task: the agent didn't move #${t.number} out of Planned within 15 minutes`,
      },
    ]);
  });

  it("flags a task the agent left in Planned past the grace period", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    const { s, task, engine, runs, turnOn, behaviour } = setup();
    const t = task("Flagged");
    behaviour.onStart = () => {};
    turnOn({ graceMinutes: 2 });
    const pass = engine.pass();
    await vi.advanceTimersByTimeAsync(0);
    await pass;
    expect(runs()).toMatchObject([{ status: "running" }]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runs()).toMatchObject([{ status: "running" }]);
    await vi.advanceTimersByTimeAsync(60_000 + START_POLL_MS);
    await engine.idle();
    expect(runs()).toMatchObject([
      {
        status: "failed",
        needsAttention: true,
        threadUrl: expect.stringContaining("thread-1"),
        error: "Sail couldn't start this task: the agent didn't move #" + t.number + " out of Planned within 2 minutes",
      },
    ]);
    expect(s.tasks.summary(t.id).attention.map((a) => a.kind)).toContain("sail");
  });

  it("fails at once when the live poll sees the run's thread failed, without waiting out the grace period", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    const { s, task, engine, runs, turnOn, behaviour } = setup();
    const t = task("Flagged");
    behaviour.onStart = () => {};
    turnOn({ graceMinutes: 15 });
    const pass = engine.pass();
    await vi.advanceTimersByTimeAsync(0);
    await pass;
    await vi.advanceTimersByTimeAsync(START_POLL_MS);
    const link = s.tasks.detail(t.id).links.find((l) => l.kind === "t3_thread")!;
    s.links.setSnapshot(link.id, { title: "Sail", status: "failed" });
    await vi.advanceTimersByTimeAsync(START_POLL_MS);
    await engine.idle();
    expect(runs()).toMatchObject([
      {
        status: "failed",
        needsAttention: true,
        error: `Sail couldn't start this task: its T3 Code thread failed before moving #${t.number} out of Planned`,
      },
    ]);
  });

  it("doesn't count a failed snapshot from before the runner returned: the runner prepared the thread again", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    const { s, task, engine, runs, turnOn, behaviour } = setup();
    const t = task("Flagged");
    // The live poll saw the first preparation fail; the runner's retry worked, and the poll hasn't looked since.
    behaviour.onStart = (_request, taskId) => {
      const link = s.tasks.detail(taskId).links.find((l) => l.kind === "t3_thread")!;
      s.links.setSnapshot(link.id, { title: "Sail", status: "failed" });
    };
    turnOn();
    const pass = engine.pass();
    await vi.advanceTimersByTimeAsync(1);
    await pass;
    await vi.advanceTimersByTimeAsync(START_POLL_MS * 2);
    expect(runs()).toMatchObject([{ status: "running" }]);
    s.tasks.move(t.id, { status: "in_progress" }, "agent");
    await vi.advanceTimersByTimeAsync(START_POLL_MS);
    await engine.idle();
    expect(runs()).toMatchObject([{ status: "succeeded", needsAttention: false }]);
  });

  it("starts from the configured branch and tells the agent which skill to follow", async () => {
    const { task, pass, requests, turnOn } = setup();
    task("Flagged");
    turnOn({
      baseRef: "feat/sail",
      skill: { source: "global", name: "implement", path: "/home/u/.claude/skills/implement/SKILL.md" },
    });
    await pass();
    expect(requests[0]?.workspace).toEqual({ baseRef: "feat/sail" });
    expect(requests[0]?.prompt).toContain('read the skill "implement" at /home/u/.claude/skills/implement/SKILL.md');
  });

  it("gives the agent the text of a skill the board holds, rather than a path on the server", async () => {
    const { s, task, pass, requests, turnOn } = setup();
    task("Flagged");
    s.skills.add({ name: "implement", body: "---\nname: implement\n---\nWrite the test first." });
    turnOn({ skill: { source: "global", name: "implement", path: "~/.claude/skills/implement/SKILL.md" } });
    await pass();
    expect(requests[0]?.prompt).toContain('follow the skill "implement":\n\nWrite the test first.');
    expect(requests[0]?.prompt).not.toContain("SKILL.md");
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
  it("leaves a project with a repository and no folder alone, but on a cloud server", async () => {
    const { s, task, turnOn } = setup();
    task("Flagged");
    turnOn();
    const check = (cloud: boolean) =>
      startPlanned.check({
        services: s,
        engine: s.sail.engine(),
        now: new Date(),
        projects: s.projects.list().map((project) => ({
          project: { ...project, workspaceRoot: null, t3ProjectId: null, repository: "github.com/acme/app" },
          config: startPlanned.defaults,
          dryRun: false,
        })),
        board: null,
        dryRun: false,
        handsOver: () => true,
        ...(cloud ? { handsOverByRoom: true } : {}),
      });
    expect(await check(false)).toEqual([]);
    // The project runs on the test's machine, which has room for it.
    expect(await check(true)).toHaveLength(1);
  });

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

  it("records what the automation it launches starts, not what it reads as after an edit during the pass", async () => {
    let go!: () => void;
    const gate = new Promise<void>((resolve) => (go = resolve));
    let finish!: () => void;
    // Built in, so it runs before any custom automation in a pass, and the pass waits for it.
    const waiting: Automation = {
      ...autoArchive,
      key: "test_waiting",
      alwaysOn: true,
      check: () => gate.then(() => []),
    };
    const { s, task, engine, requests, turnOn, machineCap } = setup({
      alsoBuiltIn: [waiting],
      sendsWork: true,
      behaviour: { headless: true, onStart: () => {}, working: new Promise((resolve) => (finish = resolve)) },
    });
    const look = asOwner(() =>
      s.customAutomations.create({
        name: "Look",
        trigger: { kind: "status_change", to: "planned", from: null },
        filters: { labels: [], excludeLabels: [] },
        action: CustomAction.parse({ kind: "agent", prompt: "Look around" }),
      } as never),
    );
    const key = customAutomationKey(look.id);
    asOwner(() => s.sail.setScope("board", null, key, { mode: "on" }));
    // Room for both on the machine: only the rule can hold the second back.
    machineCap(3);
    const agent = s.customAutomations.get(look.id).action;
    const t = task("Build", { sail: false });
    const first = engine.pass();
    try {
      // Turned into a shell command while the pass waits, which still launches the agent it read at its start.
      asOwner(() =>
        s.customAutomations.update(look.id, { action: CustomAction.parse({ kind: "shell", command: "echo hello" }) }),
      );
      go();
      await vi.waitFor(() => expect(requests.map((r) => r.run.automation)).toEqual([key]));
      asOwner(() => s.customAutomations.update(look.id, { action: agent }));
      s.tasks.update(t.id, { sail: true }, "user");
      turnOn();
      await engine.pass();
      expect(requests).toHaveLength(1);
      expect(liveAgent(s, t.id)).toMatch(/still going/);
    } finally {
      finish();
      await first;
      await engine.idle();
    }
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

  it.each(["idle", "running"] as const)(
    "holds nothing back once its turn is over, though its session is still open (%s)",
    async (own) => {
      const { s, planning, chat, startable, pass, requests, behaviour, runs } = planned();
      chat("working", "busy");
      await pass();
      expect(requests).toHaveLength(0);
      chat("done", own);
      expect(startable()).toBe(true);
      const refusals: unknown[] = [];
      behaviour.whileWaiting = () => refusals.push(startRefusalOf(s, runs()[0]!.id));
      await pass();
      expect(requests).toHaveLength(1);
      expect(refusals).toEqual([null]);
      expect(runs()).toMatchObject([{ taskId: planning.id, status: "succeeded" }]);
    },
  );
});

describe("start planned tasks: an abandoned start's entry (sail.md, Start planned tasks)", () => {
  it("is given back when the machine refused it for an agent at work, though that agent is idle by the time Cortex hears", async () => {
    const { task, pass, runs, requests, behaviour, turnOn } = setup();
    // The machine saw an older thread working; it is idle again by the time Cortex reads the job's result.
    behaviour.refuse = () =>
      new RunAbandonedError("its T3 Code thread may still be at work", {
        giveBack: true,
      });
    const t = task("Build");
    turnOn();
    await pass();
    expect(runs()).toMatchObject([{ taskId: t.id, status: "skipped" }]);
    // Given back: the next pass starts it.
    delete behaviour.refuse;
    await pass();
    expect(requests).toHaveLength(2);
  });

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
    nextMillisecond();
    for (const link of s.tasks.summary(t.id).links) s.links.setSnapshot(link.id, { status: "finished", inApp: false });
    await pass();
    expect(requests).toHaveLength(2);
  });

  /** What can stop a task itself being started while its start waits, and what puts it right. */
  type Setup = ReturnType<typeof setup>;
  const reasons: Array<{
    name: string;
    why: string;
    stop: (t: Setup, taskId: string) => void;
    lift: (t: Setup, taskId: string) => void;
  }> = [
    {
      name: "its approval was cancelled",
      why: "it needs approval",
      stop: ({ s }, id) =>
        asRequester({ kind: "client", id: "non-owner", name: "agent" }, () =>
          s.tasks.update(id, { planContext: "Another way" }, "agent"),
        ),
      lift: ({ s }, id) => asOwner(() => s.approvals.approve(id, s.tasks.summary(id).gate?.version ?? "")),
    },
    {
      name: "its Sail flag was switched off",
      why: "its Sail flag isn't On",
      stop: ({ s }, id) => asOwner(() => s.tasks.update(id, { sail: false }, "user")),
      lift: ({ s }, id) => asOwner(() => s.tasks.update(id, { sail: true }, "user")),
    },
    {
      name: "a blocker was added",
      why: "it's blocked by unfinished tasks",
      stop: ({ s, task }, id) => {
        const blocker = task("Blocker", { sail: false });
        asOwner(() => s.tasks.update(id, { addBlockedBy: [blocker.id] }, "user"));
      },
      lift: ({ s }, id) => {
        for (const blocker of s.tasks.detail(id).blockedBy) s.tasks.move(blocker.id, { status: "done" }, "user");
      },
    },
  ];
  /** Where the start hears of it: here as it waits, at its launch, or from the machine about to launch it. */
  const places = ["whileWaiting", "atLaunch", "refuse"] as const;

  it.each(reasons.flatMap((reason) => places.map((place) => ({ ...reason, place }))))(
    "is given back when $name meanwhile ($place), and started only once that is put right",
    async ({ why, stop, lift, place }) => {
      const t = setup();
      const { s, task, pass, runs, requests, behaviour, turnOn } = t;
      const made = task("Build");
      const entered = s.tasks.summary(made.id).statusChangedAt;
      if (place === "refuse") {
        behaviour.refuse = (id) => {
          stop(t, id);
          return new RunAbandonedError(why, { giveBack: true });
        };
      } else behaviour[place] = (id) => stop(t, id);
      turnOn();
      await pass();
      // The fake runner words a wait that ended itself.
      const said = expect.stringContaining(place === "whileWaiting" ? "Skipped" : why);
      expect(runs()).toMatchObject([{ taskId: made.id, status: "skipped", needsAttention: false, summary: said }]);
      delete behaviour[place];
      // While the reason holds, nothing is started and no run is recorded.
      await pass();
      await pass();
      expect(requests).toHaveLength(1);
      expect(runs()).toHaveLength(1);
      lift(t, made.id);
      expect(s.tasks.summary(made.id).statusChangedAt).toBe(entered);
      await pass();
      expect(requests).toHaveLength(2);
      expect(s.tasks.summary(made.id).status).toBe("in_progress");
    },
  );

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

  it("is judged as the refusal was made: one from a machine that says nothing of it stays spent", async () => {
    const { task, pass, runs, requests, behaviour, turnOn } = setup();
    // A machine too old to say the entry is given back.
    behaviour.refuse = () => new RunAbandonedError("it needs approval");
    const made = task("Build");
    turnOn();
    await pass();
    expect(runs()).toMatchObject([{ taskId: made.id, status: "skipped" }]);
    delete behaviour.refuse;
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

  it("isn't given back for a stop, though an unrelated link of the task is live then", async () => {
    const { s, task, pass, runs, requests, behaviour, turnOn } = setup();
    const t = task("Build");
    behaviour.refuse = (taskId) => {
      // A live thread linked meanwhile, which had nothing to do with why the start ended.
      s.links.add(taskId, { t3Thread: { environmentId: "env-1", threadId: "other" } }, "user");
      return new RunAbandonedError("it was stopped: requested");
    };
    turnOn();
    await pass();
    expect(runs()).toMatchObject([{ taskId: t.id, status: "skipped" }]);
    // The entry is spent: once that thread is done, the task isn't started again for the same entry.
    delete behaviour.refuse;
    for (const link of s.tasks.summary(t.id).links) s.links.setSnapshot(link.id, { status: "finished", inApp: false });
    await pass();
    expect(requests).toHaveLength(1);
  });
});

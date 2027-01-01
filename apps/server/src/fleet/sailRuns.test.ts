import {
  CustomAction,
  customAutomationId,
  customAutomationKey,
  customEnvName,
  SAIL_AUTO_ARCHIVE,
  SAIL_FIX_PRS,
  SAIL_START_PLANNED,
  SAIL_UNSTICK,
  t3DesktopThreadUrl,
  type AgentSessionStatus,
  type CustomTrigger,
  type T3ThreadRef,
} from "@repo/contracts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBoardAndRunner } from "../test/boardAndRunner.ts";
import { asOwner } from "../test/signIn.ts";
import { SERVER_WAIT } from "../test/timeouts.ts";
import { wouldStart } from "../sail/capacity.ts";
import type { Runner, RunnerRequest } from "../sail/types.ts";
import type { ScriptRequest } from "../integrations/scriptRunner.ts";
import type { ShellRequest } from "../integrations/shellCommand.ts";

// The runs Sail starts on a machine from Cortex: Start planned (in folder projects too, once per entry to Planned) and
// custom automations' checks and scripts.

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.useRealTimers();
});

const COPIED = { title: "App", remote: "github.com/acme/app", remoteUrl: "https://github.com/acme/app" };
const PLAN = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
const HOURLY: CustomTrigger = { kind: "schedule", schedule: { kind: "hourly", everyHours: 1 } };
const AGENT = CustomAction.parse({ kind: "agent", prompt: "Look around" });
const CHECK = { language: "sh" as const, body: "list-tickets", timeoutSeconds: 60 };

interface Did {
  agents: RunnerRequest[];
  commands: ShellRequest[];
  scripts: ScriptRequest[];
}

const temp = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  stops.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

/** `signedOut`: the CLIs nobody is signed in to on the machine. */
async function setup(signedOut: readonly string[] = []) {
  const did: Did = { agents: [], commands: [], scripts: [] };
  /**
   * `launch` holds a start before its launch, as a T3 wait or the repository's gate does; `agent` holds it after. With
   * `threads`, each start launches a T3 thread on the machine, which goes back to Cortex as the run's.
   */
  const hold: {
    agent: Promise<void> | null;
    launch: Promise<void> | null;
    threads: boolean;
    /** What the thread's agent does on Cortex once it is up: it moves its task out of Planned. */
    started: (taskId: string) => void;
  } = { agent: null, launch: null, threads: false, started: () => {} };
  const printed = { stdout: "" };
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-05T10:05:00.000Z"));
  const pair = await createBoardAndRunner({
    boardRole: "cortex",
    runner: {
      runnerHost: {
        logins: {
          find: (command: string) => `/usr/bin/${command}`,
          run: (command: string) =>
            Promise.resolve(
              signedOut.includes(command.split("/").at(-1)!)
                ? { code: 1, stdout: '{"loggedIn":false}', stderr: "Not logged in" }
                : { code: 0, stdout: '{"loggedIn":true}', stderr: "" },
            ),
        },
      },
      sailRunner: {
        async start(request) {
          await hold.launch;
          // The launch itself, after every wait: as the real runner asks it.
          await request.beforeLaunch?.();
          did.agents.push(request);
          if (hold.threads) {
            const ref: T3ThreadRef = {
              environmentId: "env-engine",
              threadId: `thread-${did.agents.length}`,
              machine: { id: "engine", name: "engine" },
            };
            request.onThread?.(ref);
            hold.started(request.carriedTask!.id);
            await hold.agent;
            return { runner: "t3", threadUrl: t3DesktopThreadUrl(ref), result: null };
          }
          await hold.agent;
          return { runner: "headless", result: "Done", output: { summary: "Looked", handover: "Nothing waits" } };
        },
      } satisfies Runner,
      runShell: (request: ShellRequest) => {
        did.commands.push(request);
        return Promise.resolve({ exitCode: 0, output: "ran", timedOut: false });
      },
      runScript: (request: ScriptRequest) => {
        did.scripts.push(request);
        return Promise.resolve({
          exitCode: 0,
          output: "ran",
          stdout: printed.stdout,
          stderr: "",
          stdoutTruncated: false,
          timedOut: false,
        });
      },
    },
  });
  stops.push(pair.stop);
  const { board, machine, clock, setUpFor } = pair;
  clock.now = new Date();
  const s = board.services;
  hold.started = (taskId) => s.tasks.move(taskId, { status: "in_progress" }, "agent");
  const project = s.projects.create({ title: "App", repository: "github.com/acme/app" });
  await setUpFor({ id: project.id, ...COPIED });
  await board.integrations.fleet.check(machine.id);
  s.settings.update({ providers: [{ id: "claude-code", enabled: true, cliPath: null }] });
  asOwner(() => s.projects.update(project.id, { runOn: machine.id }));
  const automation = (name: string, trigger: CustomTrigger, action: CustomAction) => {
    const made = asOwner(() =>
      s.customAutomations.create({ name, trigger, filters: { labels: [], excludeLabels: [] }, action } as never),
    );
    const key = customAutomationKey(made.id);
    asOwner(() => s.sail.setScope("board", null, key, { mode: "on" }));
    return key;
  };
  const later = (minutes: number) => {
    clock.now = new Date(clock.now.getTime() + minutes * 60_000);
    vi.setSystemTime(Date.now() + minutes * 60_000);
  };
  /** A planned task the owner approved, in `projectId`. */
  const task = (title: string, projectId = project.id) => {
    const made = asOwner(() => s.tasks.create({ projectId, title, plan: PLAN }));
    asOwner(() => s.tasks.move(made.id, { status: "planned" }, "user"));
    asOwner(() => s.approvals.approve(made.id, s.tasks.summary(made.id).gate?.version ?? ""));
    return made;
  };
  /** A Sail-flagged planned task held by the machine, with Start planned on. */
  const sailTask = async (projectId = project.id) => {
    asOwner(() => s.sail.setScope("board", null, SAIL_START_PLANNED, { mode: "on" }));
    later(1);
    const made = task("Build", projectId);
    asOwner(() => s.tasks.update(made.id, { sail: true }, "user"));
    await asOwner(() => board.integrations.fleetSync.handOver(made.id, machine.id, "user"));
    await pair.sync();
    return made;
  };
  const passes = async () => {
    await board.integrations.sailSettled();
    await pair.sync();
    await board.integrations.sailSettled();
  };
  return { ...pair, s, did, hold, printed, project, automation, later, task, sailTask, passes };
}

describe("Start planned on a machine", () => {
  it("starts a task in a folder project, once its owner approved it", async () => {
    const { s, machine, did, sailTask, passes } = await setup();
    const folder = temp("folder-project-");
    const notes = asOwner(() => s.projects.create({ onMachine: { machineId: machine.id, folder } }));
    const made = await sailTask(notes.id);
    expect(wouldStart(s, s.tasks.summary(made.id))).toBe(true);
    await passes();
    expect(did.agents.map((a) => a.carriedTask?.id)).toEqual([made.id]);
  });

  it("starts nothing more when the task goes back to Planned while its first agent still runs", async () => {
    const { s, machine, did, hold, later, sailTask, board, passes } = await setup();
    asOwner(() => s.sail.setMachineLimits(machine.id, { maxConcurrent: 3 }));
    let release!: () => void;
    hold.agent = new Promise((resolve) => (release = resolve));
    const made = await sailTask();
    const first = board.integrations.sailSettled();
    let second: Promise<void> | null = null;
    try {
      await vi.waitFor(() => expect(did.agents).toHaveLength(1));
      later(1);
      asOwner(() => s.tasks.move(made.id, { status: "in_progress" }, "user"));
      later(1);
      asOwner(() => s.tasks.move(made.id, { status: "planned" }, "user"));
      expect(s.sail.runsForTask(made.id)[0]?.status).toBe("running");
      second = board.integrations.sailSettled();
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(did.agents.map((a) => a.carriedTask?.id)).toEqual([made.id]);
    } finally {
      release();
      await first;
      await second;
    }
    // Its agent done, the entry it came back to Planned with is tried.
    await passes();
    expect(did.agents.map((a) => a.carriedTask?.id)).toEqual([made.id, made.id]);
  });

  it("lets the agents of a machine switched off finish, and starts nothing new there until it is on again", async () => {
    const { s, machine, did, hold, sailTask, task, later, board, passes } = await setup();
    asOwner(() => s.sail.setMachineLimits(machine.id, { maxConcurrent: 3 }));
    let release!: () => void;
    hold.agent = new Promise((resolve) => (release = resolve));
    const first = await sailTask();
    const running = board.integrations.sailSettled();
    try {
      await vi.waitFor(() => expect(did.agents).toHaveLength(1));
      asOwner(() => board.integrations.fleet.update(machine.id, { takesWork: "no" }));
      asOwner(() => s.tasks.move(first.id, { status: "in_progress" }, "claude"));
      expect(s.sail.runsForTask(first.id)[0]?.status).toBe("running");
    } finally {
      release();
      await running;
    }
    await passes();
    expect(s.sail.runsForTask(first.id)[0]?.status).toBe("succeeded");
    later(1);
    const second = task("Build more");
    asOwner(() => s.tasks.update(second.id, { sail: true }, "user"));
    await passes();
    expect(did.agents.map((a) => a.carriedTask?.id)).toEqual([first.id]);
    asOwner(() => board.integrations.fleet.update(machine.id, { takesWork: "yes" }));
    await passes();
    expect(did.agents.map((a) => a.carriedTask?.id)).toEqual([first.id, second.id]);
  });

  describe("never beside an agent still linked to the task", () => {
    /** The task's thread `n` as the machine last reported it, read on Cortex now. */
    const report = (
      s: Awaited<ReturnType<typeof setup>>["s"],
      taskId: string,
      n: number,
      status: "working" | "idle",
    ) => {
      const link = s.tasks.detail(taskId).links.find((l) => l.kind === "t3_thread" && l.ref.threadId === `thread-${n}`);
      if (!link) throw new Error(`thread-${n} isn't linked`);
      s.links.setSnapshot(link.id, { title: "T", status, lastActivityAt: new Date().toISOString() });
    };
    /** Out of Planned and back: a new entry, which Start planned tries once. */
    const reenter = (s: Awaited<ReturnType<typeof setup>>["s"], taskId: string, later: (minutes: number) => void) => {
      later(1);
      asOwner(() => s.tasks.move(taskId, { status: "in_progress" }, "user"));
      later(1);
      asOwner(() => s.tasks.move(taskId, { status: "planned" }, "user"));
    };

    it("asks Cortex at the launch: an older thread back at work during the wait stops it, and the entry waits", async () => {
      const { s, machine, did, hold, later, sailTask, board, passes, sync } = await setup();
      asOwner(() => s.sail.setMachineLimits(machine.id, { maxConcurrent: 3 }));
      hold.threads = true;
      const made = await sailTask();
      await passes();
      expect(did.agents).toHaveLength(1);
      later(1);
      report(s, made.id, 1, "idle");
      reenter(s, made.id, later);
      await sync();
      let release!: () => void;
      hold.launch = new Promise((resolve) => (release = resolve));
      const pass = board.integrations.sailSettled();
      // Held at the machine, before its launch: the first thread goes back to work on Cortex meanwhile.
      await vi.waitFor(() => expect(s.sail.runsForTask(made.id)[0]?.status).toBe("running"));
      report(s, made.id, 1, "working");
      release();
      await pass;
      hold.launch = null;
      expect(did.agents).toHaveLength(1);
      expect(s.sail.runsForTask(made.id)[0]).toMatchObject({ status: "skipped" });
      // The entry was given back: once the first thread is done, it starts.
      later(1);
      report(s, made.id, 1, "idle");
      await passes();
      expect(did.agents).toHaveLength(2);
    });

    it("goes by what each thread said since its launch ended, the first one's too after many more", async () => {
      const { s, machine, did, hold, later, sailTask, board, passes } = await setup();
      asOwner(() => s.sail.setMachineLimits(machine.id, { maxConcurrent: 3 }));
      hold.threads = true;
      let release!: () => void;
      hold.agent = new Promise((resolve) => (release = resolve));
      const made = await sailTask();
      const pass = board.integrations.sailSettled();
      await vi.waitFor(() => expect(did.agents).toHaveLength(1), SERVER_WAIT);
      await vi.waitFor(() => report(s, made.id, 1, "idle"), SERVER_WAIT);
      // The machine saw the new thread idle while the launch was still going; nothing since.
      later(1);
      release();
      await pass;
      hold.agent = null;
      reenter(s, made.id, later);
      await passes();
      expect(did.agents).toHaveLength(1);

      // Its word after the launch ended counts, as each later one's.
      for (let n = 1; n <= 5; n++) {
        report(s, made.id, n, "idle");
        await passes();
        expect(did.agents).toHaveLength(n + 1);
        later(1);
        reenter(s, made.id, later);
      }
      report(s, made.id, 6, "idle");
      report(s, made.id, 1, "working");
      await passes();
      expect(did.agents).toHaveLength(6);
      later(1);
      report(s, made.id, 1, "idle");
      await passes();
      expect(did.agents).toHaveLength(7);
    });
  });

  describe("never beside another agent run going on the task, or a session not read as ended", () => {
    it("counts any other agent run of the task, by what it started as, and no run that starts no agent", async () => {
      const { s, did, sailTask, passes, automation } = await setup();
      const look = automation("Look", HOURLY, AGENT);
      const made = await sailTask();
      const startable = () => wouldStart(s, s.tasks.summary(made.id));
      let runs = 0;
      /** A run going on the task, recorded as the engine records it: with whether its automation starts an agent. */
      const going = (key: string, startsAgent = true) =>
        s.sail.start(
          s.sail.record({
            automation: key,
            candidate: { dedupeKey: `other:${++runs}`, summary: "Other", taskId: made.id, projectId: made.projectId },
            dryRun: false,
            startsAgent,
          })!.id,
        );
      const done = (id: string) => s.sail.finish(id, { status: "succeeded", summary: "Done" });
      // Archiving starts no agent.
      going(SAIL_AUTO_ARCHIVE, false);
      expect(startable()).toBe(true);
      // Fix PRs, Unstick and an automation the board no longer knows (a custom one deleted since) all may have one.
      for (const key of [SAIL_FIX_PRS, SAIL_UNSTICK, customAutomationKey("gone")]) {
        const run = going(key);
        expect([key, startable()]).toEqual([key, false]);
        done(run.id);
      }
      // An agent is still at work when the owner turns its automation into a shell command.
      const looking = going(look);
      asOwner(() =>
        s.customAutomations.update(customAutomationId(look)!, {
          action: CustomAction.parse({ kind: "shell", command: "echo hello" }),
        }),
      );
      await passes();
      expect([startable(), did.agents.length]).toEqual([false, 0]);
      done(looking.id);

      // Nor beside a session it was linked to, until that is read as ended.
      const link = s.links.add(
        made.id,
        { agentSession: { harness: "claude-code", sessionId: "11111111-1111-4111-8111-111111111111", cwd: "/w" } },
        "agent",
      );
      const read = (status: AgentSessionStatus) => s.links.setSnapshot(link.id, { status, inApp: false });
      expect(startable()).toBe(false);
      const ended = { unknown: false, idle: false, busy: false, running: false, not_running: true, finished: true };
      for (const [status, free] of Object.entries({ ...ended, failed: true })) {
        read(status as AgentSessionStatus);
        expect({ status, startable: startable() }).toEqual({ status, startable: free });
      }
      read("unknown");
      await passes();
      expect(did.agents).toHaveLength(0);
      read("not_running");
      await passes();
      expect(did.agents).toHaveLength(1);
    });
  });

  it("starts one agent when two passes run at once", async () => {
    const { did, sailTask, board } = await setup();
    await sailTask();
    await Promise.all([board.integrations.sailSettled(), board.integrations.sailSettled()]);
    expect(did.agents).toHaveLength(1);
  });
});

describe("a custom automation on a machine", () => {
  it("runs each script in its project's folder there, and tells it that folder", async () => {
    const { s, machine, did, automation, later, task, passes, board, runner } = await setup();
    const folder = temp("folder-project-");
    const app = runner.services.projects.list()[0]!.workspaceRoot;
    const notes = asOwner(() => s.projects.create({ onMachine: { machineId: machine.id, folder } }));
    const script = CustomAction.parse({ kind: "script", ...CHECK });
    const ranIn = () =>
      did.scripts.splice(0).map((r) => {
        // What it is told is the folder it runs in, not the null Cortex has for a project with no checkout.
        expect((r.context as { project: { path: string | null } }).project.path).toBe(r.cwd);
        expect(r.env[customEnvName("PROJECT_PATH")]).toBe(r.cwd);
        return r.cwd;
      });

    const tried = await asOwner(() =>
      s.customAutomations.testScript({ projectId: notes.id, script: CHECK, role: "action", name: "Draft" } as never),
    );
    expect(tried.exitCode).toBe(0);
    expect(ranIn()).toEqual([folder]);

    automation("Tell", { kind: "status_change", to: "in_progress", from: null }, script);
    const made = task("Build it");
    await asOwner(() => board.integrations.fleetSync.handOver(made.id, machine.id, "user"));
    later(1);
    asOwner(() => s.tasks.move(made.id, { status: "in_progress" }, "user"));
    await passes();
    expect(ranIn()).toEqual([app]);

    // On a schedule, in every project.
    automation("Draft", HOURLY, script);
    later(61);
    await passes();
    const ran = ranIn();
    expect(ran).toHaveLength(2);
    expect(new Set(ran)).toEqual(new Set([app, folder]));
  });
});

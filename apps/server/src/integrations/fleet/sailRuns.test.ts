import {
  ANY_MACHINE,
  CustomAction,
  customAutomationKey,
  customEnvName,
  SAIL_START_PLANNED,
  type CustomTrigger,
} from "@repo/contracts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { asOwner } from "../../test/signIn.ts";
import { wouldStart } from "../../sail/automations/startPlanned.ts";
import type { Runner, RunnerRequest } from "../../sail/types.ts";
import type { ScriptRequest } from "../scriptRunner.ts";
import type { ShellRequest } from "../shellCommand.ts";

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
const TICKETS = CustomAction.parse({ kind: "agent", prompt: "Do it", check: CHECK });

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

async function setup() {
  const did: Did = { agents: [], commands: [], scripts: [] };
  const hold: { agent: Promise<void> | null } = { agent: null };
  const printed = { stdout: "" };
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-05T10:05:00.000Z"));
  const pair = await createBoardAndRunner({
    boardRole: "cortex",
    runner: {
      runnerHost: {
        logins: {
          find: (command: string) => `/usr/bin/${command}`,
          run: () => Promise.resolve({ code: 0, stdout: '{"loggedIn":true}', stderr: "" }),
        },
      },
      sailRunner: {
        async start(request) {
          did.agents.push(request);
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

  it("starts one agent when two passes run at once", async () => {
    const { did, sailTask, board } = await setup();
    await sailTask();
    await Promise.all([board.integrations.sailSettled(), board.integrations.sailSettled()]);
    expect(did.agents).toHaveLength(1);
  });
});

describe("a custom automation on a machine", () => {
  it("gives a check item's agent the board's tools", async () => {
    const { runner, did, hold, printed, automation, later, sync, board } = await setup();
    automation("Tickets", HOURLY, TICKETS);
    printed.stdout = '{"key":"T-1"}\n';
    let release!: () => void;
    hold.agent = new Promise((resolve) => (release = resolve));
    later(61);
    await sync();
    await board.integrations.sailSettled();
    await vi.waitFor(() => expect(did.scripts).toHaveLength(1));
    await sync();
    const pending = board.integrations.sailSettled();
    try {
      await vi.waitFor(() => expect(did.agents).toHaveLength(1));
      const request = did.agents[0]!;
      expect(request.runTools?.board?.tools).toContain("list_tasks");
      const answer = runner.integrations.runnerHost.bridge
        .request("callRunTool", { runId: request.run.id, name: "list_tasks", arguments: {} })
        .catch((error: unknown) => (error as Error).message);
      await sync();
      expect(await answer).toMatchObject({ text: expect.any(String) });
      expect(JSON.stringify(await answer)).not.toContain("This run has ended");
    } finally {
      release();
      await pending;
    }
  });

  it("runs a scheduled check by its machine's quiet hours, not the board's", async () => {
    const { s, machine, did, printed, automation, later, passes } = await setup();
    const { limits } = s.sail.machineLimits(machine.id);
    asOwner(() =>
      s.sail.setMachineLimits(machine.id, {
        ...limits,
        dailyRunCap: 20,
        quietHours: { enabled: false, start: "00:00", end: "23:59" },
      }),
    );
    asOwner(() => s.sail.updateEngine({ quietHours: { enabled: true, start: "00:00", end: "23:59" } }));
    automation("Tickets", HOURLY, TICKETS);
    automation("Ordinary", HOURLY, AGENT);
    printed.stdout = '{"key":"T-1"}\n';
    later(61);
    await passes();
    expect(did.scripts).toHaveLength(1);
  });

  it("runs a check on Any machine where its items' agents could start, passing over one in its quiet hours", async () => {
    const { s, machine, project, did, printed, automation, later, passes, addRunner, board } = await setup();
    const spareScripts: ScriptRequest[] = [];
    const spare = await addRunner("spare", {
      integrations: {
        runnerHost: {
          logins: {
            find: (command: string) => `/usr/bin/${command}`,
            run: () => Promise.resolve({ code: 0, stdout: '{"loggedIn":true}', stderr: "" }),
          },
        },
        runScript: (request: ScriptRequest) => {
          spareScripts.push(request);
          return Promise.resolve({
            exitCode: 0,
            output: "",
            stdout: "",
            stderr: "",
            stdoutTruncated: false,
            timedOut: false,
          });
        },
      },
    });
    const root = temp("any-check-");
    spare.app.services.workingCopies.adoptProject({ id: project.id, ...COPIED }, root);
    spare.app.services.workingCopies.setCheckout({ id: project.id, ...COPIED }, root);
    await board.integrations.fleet.check(spare.machine.id);
    // The first machine is in its quiet hours all day; the spare one has none.
    const quiet = { enabled: true, start: "00:00", end: "23:59" };
    asOwner(() =>
      s.sail.setMachineLimits(machine.id, { ...s.sail.machineLimits(machine.id).limits, quietHours: quiet }),
    );
    asOwner(() => s.projects.update(project.id, { runOn: ANY_MACHINE }));
    automation("Tickets", HOURLY, TICKETS);
    printed.stdout = "";
    later(61);
    await passes();
    await board.integrations.fleet.check(spare.machine.id);
    await board.integrations.sailSettled();
    expect([did.scripts.length, spareScripts.length]).toEqual([0, 1]);
  });

  it("gives a held task's script the task's real folder", async () => {
    const { s, machine, did, automation, later, task, passes, board } = await setup();
    automation(
      "Tell",
      { kind: "status_change", to: "in_progress", from: null },
      CustomAction.parse({ kind: "script", ...CHECK }),
    );
    const made = task("Build it");
    await asOwner(() => board.integrations.fleetSync.handOver(made.id, machine.id, "user"));
    later(1);
    asOwner(() => s.tasks.move(made.id, { status: "in_progress" }, "user"));
    await passes();
    const script = did.scripts[0]!;
    expect(script.cwd).toBeTruthy();
    expect((script.context as { project: { path: string | null } }).project.path).toBe(script.cwd);
  });

  it("tests a script in a folder project's folder on its machine", async () => {
    const { s, machine, did } = await setup();
    const folder = temp("folder-project-");
    const notes = asOwner(() => s.projects.create({ onMachine: { machineId: machine.id, folder } }));
    const answer = await asOwner(() =>
      s.customAutomations.testScript({ projectId: notes.id, script: CHECK, role: "action", name: "Draft" } as never),
    );
    expect(answer.exitCode).toBe(0);
    const script = did.scripts[0]!;
    expect(script.cwd).toBe(folder);
    // What it is told of its folder is the folder it runs in, not the null Cortex has for a project with no checkout.
    expect((script.context as { project: { path: string | null } }).project.path).toBe(folder);
    expect(script.env[customEnvName("PROJECT_PATH")]).toBe(folder);
  });

  it("tells a scheduled script in a folder project the folder it runs in", async () => {
    const { s, machine, did, automation, later, passes } = await setup();
    const folder = temp("folder-project-");
    asOwner(() => s.projects.create({ onMachine: { machineId: machine.id, folder } }));
    automation("Draft", HOURLY, CustomAction.parse({ kind: "script", ...CHECK }));
    later(61);
    await passes();
    const script = did.scripts.find((r) => r.cwd === folder);
    expect(script).toBeDefined();
    expect((script!.context as { project: { path: string | null } }).project.path).toBe(folder);
  });
});

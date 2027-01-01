import {
  OFFERED_PROVIDERS,
  PROVIDERS,
  SAIL_ORCHESTRATE,
  SAIL_TASK_SESSIONS,
  customAutomationKey,
  type AgentHarness,
  type PrRef,
} from "@repo/contracts";
import { basename, dirname } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { asRequester } from "../services/requester.ts";
import { RUN_TOOLS_PATH, type RunHost } from "../mcp/runTools.ts";
import type { IntegrationOverrides } from "../integrations/deps.ts";
import type { HeadlessRunJob } from "../integrations/agents/headlessExecutor.ts";
import { headlessDriverFor } from "../integrations/agents/headlessDrivers.ts";
import type { Runner, RunnerRequest } from "../sail/types.ts";
import { createBoardAndRunner } from "../test/boardAndRunner.ts";
import { asOwner } from "../test/signIn.ts";
import { leaveUnplaced } from "../test/unplaced.ts";

// Orchestrate of a cloud server (ADR 0032): the server decides when to look, the agent runs on the project's machine,
// and what it does to the board is asked of the server, which alone knows what the run may do.

const stops: Array<() => void> = [];
const zone = process.env.TZ;
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
});

const COPIED = { title: "App", remote: "github.com/acme/app", remoteUrl: "https://github.com/acme/app" };
const PLAN = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
const MINUTE = 60_000;

type Agent = (request: RunnerRequest) => Promise<void>;

/** A git host that answers for any pull request, recording which it was asked for. */
function fakeHost(asked: PrRef[]): RunHost {
  return {
    async getPr(ref) {
      asked.push(ref);
      return {
        number: ref.number,
        url: `https://${ref.host}/${ref.repo}/pull/${ref.number}`,
        title: "Add widgets",
        body: "",
        state: "open",
        draft: false,
        author: "octo",
        baseRef: "main",
        headRef: "feat/widgets",
        headSha: "abc123",
        additions: 1,
        deletions: 0,
        changedFiles: 0,
      };
    },
    listFiles: () => Promise.resolve([]),
    changesSince: () => Promise.reject(new Error("not used")),
    getDiff: () => Promise.reject(new Error("not used")),
    getComments: () => Promise.resolve([]),
    getIssue: () => Promise.reject(new Error("not used")),
  };
}

async function setup(own: IntegrationOverrides = {}) {
  const started: RunnerRequest[] = [];
  const asked: PrRef[] = [];
  /** What the agent of a look does on the machine before it answers. */
  const agent: { does: Agent } = { does: () => Promise.resolve() };
  const sailRunner: Runner = {
    async start(request, update) {
      started.push(request);
      update?.({ runner: "headless", sessionId: "11111111-2222-4333-8444-555555555555", costUsd: 0.5 });
      if (request.run.automation !== SAIL_TASK_SESSIONS) await agent.does(request);
      return { runner: "headless", result: "Done", output: { summary: "Looked", handover: "Watching the stall" } };
    },
  };
  const pair = await createBoardAndRunner({
    boardRole: "cortex",
    runner: {
      ...(own.headlessExecutor ? {} : { sailRunner }),
      gitHost: fakeHost(asked),
      runnerHost: {
        logins: {
          find: (command: string) => `/usr/bin/${command}`,
          run: () => Promise.resolve({ code: 0, stdout: '{"loggedIn":true}', stderr: "" }),
        },
      },
      ...own,
    },
  });
  stops.push(pair.stop);
  const { board, runner, machine, clock, setUpFor, sync } = pair;
  vi.useFakeTimers({ toFake: ["Date"] });
  const setTime = (to: Date) => {
    clock.now = to;
    vi.setSystemTime(to);
  };
  setTime(new Date("2026-01-05T12:05:00.000Z"));
  const later = (minutes: number) => setTime(new Date(clock.now.getTime() + minutes * MINUTE));
  const project = board.services.projects.create({ title: "App", repository: "github.com/acme/app" });
  await setUpFor({ id: project.id, ...COPIED });
  await board.integrations.fleet.check(machine.id);
  board.services.settings.update({ providers: [{ id: "claude-code", enabled: true, cliPath: null }] });
  const inZone = (timeZone: string) =>
    board.services.fleet.observe(machine.id, { version: "1.0.0", protocolVersion: 1, timeZone });
  inZone("Europe/London");
  asOwner(() =>
    board.services.sail.setScope("project", project.id, SAIL_ORCHESTRATE, {
      mode: "on",
      config: { everyMinutes: 30 },
    }),
  );
  const runOn = (machineId: string | null) =>
    asOwner(() => board.services.projects.update(project.id, { runOn: machineId }));
  /** A task that has stalled: in progress, with nothing at work on it. */
  const stalled = (title: string, projectId = project.id) => {
    const made = asOwner(() => board.services.tasks.create({ projectId, title, plan: PLAN }));
    asOwner(() => board.services.tasks.move(made.id, { status: "planned" }, "user"));
    asOwner(() => board.services.approvals.approve(made.id, board.services.tasks.summary(made.id).gate?.version ?? ""));
    asOwner(() => board.services.tasks.move(made.id, { status: "in_progress" }, "user"));
    return made;
  };
  const pass = () => board.integrations.sailSettled();
  const looks = () => started.filter((r) => r.run.automation === SAIL_ORCHESTRATE);
  const runs = (automation = SAIL_ORCHESTRATE) => board.services.sail.history({ automation, limit: 50 }).runs;
  /** Calls a tool of the run as its agent on the machine does, while the server polls the machine. */
  const call = async (
    request: Pick<RunnerRequest, "run" | "runTools">,
    name: string,
    args: Record<string, unknown>,
  ) => {
    const { token, revoke } = runner.integrations.runTools.tokens.mint(request.run.id, request.runTools!, MINUTE);
    const progress = { settled: false };
    const asking = runner.request(RUN_TOOLS_PATH, {
      method: "POST",
      headers: { accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
      json: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    });
    const answer = Promise.resolve(asking).finally(() => {
      progress.settled = true;
    });
    for (let i = 0; i < 200 && !progress.settled; i += 1) {
      await sync().catch(() => {});
      await new Promise((resolve) => {
        setTimeout(resolve, 1);
      });
    }
    const body = (await (await answer).json()) as {
      result?: { content: Array<{ text: string }>; isError?: boolean };
      error?: { message: string };
    };
    revoke();
    return {
      text: body.result?.content[0]?.text ?? body.error?.message ?? "",
      isError: body.result?.isError !== undefined && body.result.isError,
    };
  };
  await sync();
  return { ...pair, started, asked, agent, setTime, later, project, inZone, runOn, stalled, pass, looks, runs, call };
}

describe("Orchestrate from a cloud server", () => {
  it("doesn't send a look that was switched off while it was on its way (fleet.md#the-dispatch-fence)", async () => {
    const { board, machine, project, net, runOn, stalled, pass, looks, runs } = await setup();
    runOn(machine.id);
    stalled("Stuck");
    // A change of settings to send first, whose answer is held.
    board.services.settings.update({
      providers: [
        { id: "claude-code", enabled: true, cliPath: null },
        { id: "codex", enabled: true, cliPath: null },
      ],
    });
    let open!: () => void;
    const held = new Promise<void>((resolve) => (open = resolve));
    let waiting = false;
    net.answering = async (path) => {
      if (path === "/fleet/settings") {
        waiting = true;
        await held;
      }
    };
    const going = pass();
    try {
      await vi.waitFor(() => expect(waiting).toBe(true));
      asOwner(() => board.services.sail.setScope("project", project.id, SAIL_ORCHESTRATE, { mode: "off" }));
    } finally {
      open();
      await going;
    }
    expect(looks()).toEqual([]);
    expect(runs()).toMatchObject([{ status: "skipped" }]);
  });
});

describe("a look on a machine, whichever provider runs it", () => {
  it.each(OFFERED_PROVIDERS.filter((id) => PROVIDERS[id].harness))("is locked down on %s as on a board", async (id) => {
    const jobs: Array<{ harness: AgentHarness; job: HeadlessRunJob }> = [];
    const { board, machine, runOn, stalled, pass, runs } = await setup({
      headlessExecutor: {
        driverFor: headlessDriverFor,
        realProcess: false,
        run: (driver, job) => {
          jobs.push({ harness: driver.harness, job });
          return Promise.resolve({
            ok: true,
            error: null,
            result: "Done",
            output: { summary: "Looked", handover: "Kept" },
            costUsd: 0.1,
            sessionId: null,
            usage: [],
          });
        },
      },
    });
    board.services.settings.update({ providers: [{ id, enabled: true, cliPath: null }] });
    runOn(machine.id);
    stalled("Stuck");
    await pass();
    expect(runs()).toMatchObject([{ status: "succeeded", sentTo: { id: machine.id } }]);
    expect(jobs).toMatchObject([
      {
        harness: PROVIDERS[id].harness,
        job: {
          input: { access: "read-only", untrusted: true },
          runTools: { runId: runs()[0]!.id, scope: { board: { onServer: true }, host: { onServer: true } } },
        },
      },
    ]);
  });
});

describe("the tools of a look on a machine", () => {
  it("read and change the server's board, as Orchestrate, in its own project only", async () => {
    const { board, machine, runOn, stalled, pass, agent, call } = await setup();
    runOn(machine.id);
    const task = stalled("Stuck");
    const other = asOwner(() =>
      board.services.projects.create({ title: "Other", repository: "github.com/acme/other" }),
    );
    const elsewhere = stalled("Not yours", other.id);
    const number = (id: string) => `#${board.services.tasks.summary(id).number}`;
    const said: Array<{ text: string; isError: boolean }> = [];
    agent.does = async (request) => {
      said.push(await call(request, "get_task", { task: number(task.id) }));
      said.push(await call(request, "add_note", { task: number(task.id), text: "Asked for a session" }));
      said.push(await call(request, "add_note", { task: number(elsewhere.id), text: "Hello" }));
    };
    await pass();
    const [read, noted, refused] = said;
    expect(read!.text).toContain("Stuck");
    expect(noted!.isError).toBe(false);
    expect(refused).toMatchObject({ isError: true });
    expect(refused!.text).toContain("isn't in App, the project this run looks after");
    const notes = (id: string) => board.services.tasks.detail(id).events.filter((e) => e.type === "note");
    expect(notes(task.id)).toMatchObject([{ actor: "orchestrate", payload: { text: "Asked for a session" } }]);
    expect(notes(elsewhere.id)).toEqual([]);
  });

  it("find the project by the short name of its folder, which a check item's prompt gives", async () => {
    const { board, runner, machine, project, runOn, later, pass, agent, call } = await setup({
      runScript: () =>
        Promise.resolve({
          exitCode: 0,
          output: "",
          timedOut: false,
          stdout: '{"key":"red"}',
          stdoutTruncated: false,
          stderr: "",
        }),
    });
    runOn(machine.id);
    asOwner(() => board.services.tasks.create({ projectId: project.id, title: "In the app" }));
    const other = asOwner(() =>
      board.services.projects.create({ title: "Other", repository: "github.com/acme/other" }),
    );
    asOwner(() => board.services.tasks.create({ projectId: other.id, title: "In the other" }));
    const custom = asOwner(() =>
      board.services.customAutomations.create({
        name: "Main is red",
        trigger: { kind: "schedule", schedule: { kind: "minutes", everyMinutes: 5 } },
        projectIds: [project.id],
        action: { kind: "agent", prompt: "Look in {{project.path}}", check: { language: "node", body: "print" } },
      }),
    );
    asOwner(() => board.services.sail.setScope("project", project.id, customAutomationKey(custom.id), { mode: "on" }));
    const folder = runner.services.workingCopies.checkoutOf({ id: project.id, ...COPIED })!;
    vi.stubEnv("HOME", dirname(folder));
    vi.stubEnv("USERPROFILE", dirname(folder));
    const said: Array<{ text: string; isError: boolean }> = [];
    agent.does = async (request) => {
      if (request.run.automation !== customAutomationKey(custom.id)) return;
      expect(request.runTools?.board).toMatchObject({ onServer: true });
      said.push(await call(request, "list_tasks", { workspacePath: `~/${basename(folder)}` }));
      said.push(await call(request, "list_tasks", { workspacePath: "~/not-set-up" }));
    };
    later(5);
    // The first pass starts the check; one after it has ended starts the item's agent.
    await vi.waitFor(async () => {
      await pass();
      expect(said).toHaveLength(2);
    });
    expect(said[0]).toMatchObject({ isError: false });
    expect(said[0]!.text).toContain("In the app");
    expect(said[0]!.text).not.toContain("In the other");
    expect(said[1]!.text).not.toMatch(/In the (app|other)/);
  });

  it("answer nothing a machine makes up: another tool, another run, one that ended", async () => {
    const { machine, runOn, stalled, pass, agent, call, looks, addRunner, board } = await setup();
    runOn(machine.id);
    const task = stalled("Stuck");
    const ref = `#${board.services.tasks.summary(task.id).number}`;
    const said: string[] = [];
    const spare = await addRunner("spare");
    agent.does = async (request) => {
      // The machine names more tools than the run was given: the server knows which it has.
      const wider = { ...request.runTools!.board!, tools: [...request.runTools!.board!.tools, "update_task"] };
      said.push(
        (await call({ ...request, runTools: { board: wider } }, "update_task", { task: ref, title: "Mine" })).text,
      );
      const unknown = { ...request, run: { ...request.run, id: "made-up" } };
      said.push((await call(unknown, "get_task", { task: ref })).text);
      // The run is this machine's, and no other's.
      const asking = spare.app.integrations.runnerHost.bridge;
      await board.integrations.fleetSync.pump(spare.machine.id);
      const stolen = asking
        .request("callRunTool", { runId: request.run.id, name: "get_task", arguments: { task: ref } })
        .catch((error: Error) => error.message);
      await board.integrations.fleetSync.pump(spare.machine.id);
      said.push(String(await stolen));
    };
    await pass();
    expect(said[0]).toContain("update_task isn't one of this run's tools");
    expect(said[1]).toContain("This run has ended here");
    expect(said[2]).toContain("This run has ended here");
    expect(board.services.tasks.summary(task.id).title).toBe("Stuck");

    expect((await call(looks()[0]!, "add_note", { task: ref, text: "Late" })).text).toContain(
      "This run has ended here",
    );
  });

  it("read a pull request of the project with the machine's own sign-in, and no other", async () => {
    const { board, machine, runOn, stalled, pass, agent, call, asked } = await setup();
    runOn(machine.id);
    const task = stalled("Stuck");
    asOwner(() =>
      board.services.links.add(task.id, { kind: "pr", value: "https://github.com/acme/app/pull/7" }, "user"),
    );
    const said: Array<{ text: string; isError: boolean }> = [];
    agent.does = async (request) => {
      said.push(await call(request, "pr_status", { pr: "acme/app#7" }));
      said.push(await call(request, "pr_status", { pr: "acme/app#8" }));
    };
    await pass();
    expect(said[0]!.text).toContain("PR #7: Add widgets");
    expect(said[1]).toMatchObject({ isError: true });
    expect(said[1]!.text).toContain("isn't linked to a task in App");
    expect(asked.map((ref) => ref.number)).toEqual([7]);
  });
});

describe("a session a look asks for", () => {
  it("starts once on the machine the task is on, or is put on first, sent from the server with the task", async () => {
    const { board, runner, machine, runOn, stalled, pass, agent, call, started } = await setup();
    runOn(machine.id);
    const [there, nowhere] = [stalled("Stuck there"), stalled("Stuck nowhere")];
    await board.integrations.fleetSync.handOver(there.id, machine.id, "user");
    const said: string[] = [];
    agent.does = async (request) => {
      for (const { id } of [there, nowhere]) {
        const task = `#${board.services.tasks.summary(id).number}`;
        said.push((await call(request, "start_task_session", { task, note: "Finish the form" })).text);
      }
    };
    await pass();
    for (const answer of said) expect(answer).toContain("Asked for a new agent session");
    for (let i = 0; i < 3; i++) await pass();
    await runner.integrations.sailSettled();

    // The server's Task sessions sends each, carrying the task: the machine keeps no copy (ADR 0042).
    const sessions = started.filter((r) => r.run.automation === SAIL_TASK_SESSIONS);
    expect(sessions).toHaveLength(2);
    expect(new Set(sessions.map((r) => r.carriedTask?.id))).toEqual(new Set([there.id, nowhere.id]));
    for (const { id } of [there, nowhere]) {
      expect(sessions.find((r) => r.carriedTask?.id === id)?.prompt).toContain("Finish the form");
      expect(board.services.holds.get(id)?.machineId).toBe(machine.id);
      const asked = board.services.tasks
        .detail(id)
        .events.filter((e) => e.type === "note" && String(e.payload?.text).startsWith("Orchestrate asked"));
      expect(asked).toHaveLength(1);
      expect(() => runner.services.tasks.summary(id)).toThrow("Task not found");
    }
  });

  it("starts nothing on a task nobody approved, or with no machine", async () => {
    const { board, machine, project, runOn, stalled, pass, agent, call, started } = await setup();
    leaveUnplaced(board.services, project.id);
    asOwner(() => board.services.workPlaces.setOrchestrateMachine(project.id, machine.id));
    const added = asRequester({ kind: "client", id: "c1", name: "Agent" }, () => {
      const made = board.services.tasks.create({ projectId: project.id, title: "From elsewhere", plan: PLAN });
      board.services.tasks.move(made.id, { status: "in_progress" }, "agent");
      return made;
    });
    const homeless = stalled("No machine");
    const said: string[] = [];
    agent.does = async (request) => {
      for (const id of [added.id, homeless.id]) {
        const ref = `#${board.services.tasks.summary(id).number}`;
        said.push((await call(request, "start_task_session", { task: ref, note: "Go on" })).text);
      }
      const ref = `#${board.services.tasks.summary(added.id).number}`;
      said.push((await call(request, "message_task_thread", { task: ref, text: "Go on" })).text);
    };
    await pass();
    expect(said[0]).toContain("needs approval");
    expect(said[1]).toContain("no machine to run on");
    expect(said[2]).toContain("NEEDS_APPROVAL");
    runOn(machine.id);
    await pass();
    expect(started.filter((r) => r.run.automation === SAIL_TASK_SESSIONS)).toEqual([]);
  });
});

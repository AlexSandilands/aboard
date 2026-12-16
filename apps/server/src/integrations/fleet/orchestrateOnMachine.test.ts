import {
  ANY_MACHINE,
  OFFERED_PROVIDERS,
  PROVIDERS,
  SAIL_ORCHESTRATE,
  SAIL_TASK_SESSIONS,
  type AgentHarness,
  type PrRef,
} from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { asRequester } from "../../services/requester.ts";
import { RUN_TOOLS_PATH, type RunHost } from "../../mcp/runTools.ts";
import type { IntegrationOverrides } from "../index.ts";
import type { HeadlessRunJob } from "../headlessExecutor.ts";
import { headlessDriverFor } from "../headlessDrivers.ts";
import { orchestrate, orchestrateState, requestOrchestrateRun } from "../../sail/automations/orchestrate.ts";
import type { Runner, RunnerRequest } from "../../sail/types.ts";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { asOwner } from "../../test/signIn.ts";

// Orchestrate of a cloud server (ADR 0032): the server decides when to look, the agent runs on the project's machine,
// and what it does to the board is asked of the server, which alone knows what the run may do.

const stops: Array<() => void> = [];
const zone = process.env.TZ;
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.useRealTimers();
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
    getDiff: () => Promise.reject(new Error("not used")),
    getComments: () => Promise.resolve([]),
    getIssue: () => Promise.reject(new Error("not used")),
  };
}

async function setup(own: IntegrationOverrides = {}, hosted = false) {
  const started: RunnerRequest[] = [];
  const asked: PrRef[] = [];
  /** What the agent of a look does on the machine before it answers. */
  const agent: { does: Agent } = { does: () => Promise.resolve() };
  const sailRunner: Runner = {
    async start(request, update) {
      started.push(request);
      update?.({ runner: "headless", sessionId: "11111111-2222-4333-8444-555555555555", costUsd: 0.5 });
      if (request.run.automation === SAIL_ORCHESTRATE) await agent.does(request);
      return { runner: "headless", result: "Done", output: { summary: "Looked", handover: "Watching the stall" } };
    },
  };
  const pair = await createBoardAndRunner({
    boardRole: "cortex",
    ...(hosted ? { runnerHostedBy: "its-own-board" } : {}),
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
  if (!hosted) await setUpFor({ id: project.id, ...COPIED });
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
  it("looks over the project on its machine, or on the one picked for it, and nowhere without one", async () => {
    const { board, runner, machine, project, runOn, stalled, pass, looks, runs } = await setup();
    stalled("Stuck");
    const state = () =>
      orchestrateState(
        board.services,
        project.id,
        new Date(),
        board.integrations.sailPlaces().find((p) => p.automation === SAIL_ORCHESTRATE),
      );
    await pass();
    expect(runs()).toEqual([]);
    expect(state()).toMatchObject({ hold: "machine", wait: { reason: "no-machine" } });
    expect(() => requestOrchestrateRun(board.services, project.id, new Date())).toThrow("choose one first");

    // Its own machine on the Sail page stands over the project's, which has none here.
    asOwner(() => board.services.workPlaces.setOrchestrateMachine(project.id, machine.id));
    // Its slots go by the board's clock, not the machine's (ADR 0044).
    board.services.settings.update({ timeZone: "Asia/Tokyo" });
    expect(state()).toMatchObject({ hold: null, wait: null, timeZone: "Asia/Tokyo" });
    await pass();
    expect(looks()).toHaveLength(1);
    const here = runner.services.projects.list()[0]!;
    // Locked down as on a board, in this machine's folder for the push guard, with its tools bound to its project.
    expect(looks()[0]).toMatchObject({
      access: "read-only",
      untrustedInput: true,
      options: { runner: "headless" },
      repo: here.workspaceRoot,
      runTools: { board: { projectId: here.id, onServer: true }, host: { projectId: here.id, onServer: true } },
    });
    expect(runs()).toMatchObject([
      {
        status: "succeeded",
        sentTo: { id: machine.id },
        summary: "Looked over App",
        output: { handover: "Watching the stall" },
      },
    ]);
    expect(board.services.sail.lastHandover(SAIL_ORCHESTRATE, project.id, { own: true })).toBe("Watching the stall");
    // A cloud server starts no agent itself, so its count for today is its machines'.
    expect(board.services.sail.overview().today.agentRuns).toBe(1);

    asOwner(() => board.services.workPlaces.setOrchestrateMachine(project.id, null));
    expect(state().hold).toBe("machine");
    runOn(machine.id);
    expect(state().hold).not.toBe("machine");
    // On Any machine it names the one a look would go to now.
    asOwner(() => board.services.workPlaces.setOrchestrateMachine(project.id, ANY_MACHINE));
    expect(state()).toMatchObject({ machineName: machine.name, wait: null });
    expect(state().hold).not.toBe("machine");
  });

  it("looks from a board's own runner that has none of the project yet, which clones it", async () => {
    const { runner, machine, cloned, runOn, stalled, pass, looks, runs } = await setup({}, true);
    runOn(machine.id);
    stalled("Stuck");
    await pass();
    expect(runs()).toMatchObject([{ status: "succeeded", sentTo: { id: machine.id } }]);
    expect(cloned).toHaveLength(1);
    const here = runner.services.projects.list().find((p) => p.workspaceRoot === cloned[0]!.dir);
    expect(looks()).toMatchObject([{ runTools: { board: { projectId: here!.id } } }]);
  });

  it("waits for a machine that is away, without a failed run, and looks once when it is back", async () => {
    const { machine, runOn, stalled, pass, looks, runs, link, later } = await setup();
    runOn(machine.id);
    stalled("Stuck");
    await link(false);
    later(90);
    await pass();
    await pass();
    expect(runs()).toEqual([]);
    await link(true);
    await pass();
    await pass();
    expect(looks()).toHaveLength(1);
    expect(runs()).toHaveLength(1);
  });

  it("goes by the machine's quiet hours and caps, not the server's", async () => {
    const { board, machine, project, inZone, runOn, stalled, pass, looks } = await setup();
    runOn(machine.id);
    stalled("Stuck");
    // 12:05 UTC is 21:05 in Tokyo.
    inZone("Asia/Tokyo");
    const { limits } = board.services.sail.machineLimits(machine.id);
    const quietHours = { enabled: true, start: "21:00", end: "23:00" };
    asOwner(() => board.services.sail.setMachineLimits(machine.id, { ...limits, quietHours }));
    await pass();
    expect(looks()).toEqual([]);
    expect(orchestrateState(board.services, project.id, new Date()).hold).toBe("quiet_hours");
    expect(() => requestOrchestrateRun(board.services, project.id, new Date())).toThrow(
      `It's quiet hours on ${machine.name}: no agent runs start until 23:00`,
    );
    // The server's own limits hold nothing here.
    asOwner(() => board.services.sail.setMachineLimits(machine.id, { ...limits, dailyRunCap: 1 }));
    asOwner(() => board.services.sail.updateEngine({ quietHours: { enabled: true, start: "00:00", end: "23:59" } }));
    await pass();
    expect(looks()).toHaveLength(1);
    expect(() => requestOrchestrateRun(board.services, project.id, new Date())).toThrow(
      `Today's Sail run cap on ${machine.name} is reached`,
    );
  });

  it("looks again after the board's clock moves either way", async () => {
    const { board, machine, runOn, stalled, pass, looks, later } = await setup();
    const inZone = (timeZone: string) => board.services.settings.update({ timeZone });
    runOn(machine.id);
    stalled("One");
    await pass();
    expect(looks()).toHaveLength(1);
    // Five hours back: the clock shows times it showed before, which are new slots all the same.
    inZone("America/New_York");
    for (let i = 2; i <= 4; i += 1) {
      later(30);
      stalled(`Work ${i}`);
      await pass();
      expect(looks()).toHaveLength(i);
    }
    inZone("Asia/Kolkata");
    later(30);
    stalled("Later");
    await pass();
    expect(looks()).toHaveLength(5);
    // The same slot once, whatever else changes in it.
    stalled("Last");
    await pass();
    expect(looks()).toHaveLength(5);
    expect(new Set(looks().map((r) => r.run.dedupeKey)).size).toBe(5);
  });

  it("runs when asked, with nothing new to look at", async () => {
    const { board, machine, project, runOn, pass, looks, link } = await setup();
    runOn(machine.id);
    await pass();
    expect(looks()).toEqual([]);
    requestOrchestrateRun(board.services, project.id, new Date());
    await pass();
    expect(looks()).toHaveLength(1);
    await link(false);
    const at = board.integrations.sailPlaces().find((p) => p.automation === SAIL_ORCHESTRATE)!;
    expect(() => requestOrchestrateRun(board.services, project.id, new Date(), at)).toThrow("can't run in App on");
  });

  it("starts nothing on a machine whose version can't do it", async () => {
    const { board, machine, project, net, runOn, stalled, pass, looks, runs } = await setup();
    runOn(machine.id);
    stalled("Stuck");
    net.rewrite = async (path, res) => {
      if (path !== "/machine/descriptor") return res;
      const body = (await res.json()) as { capabilities: string[] };
      return Response.json({ ...body, capabilities: body.capabilities.filter((c) => c !== "projectWork") });
    };
    await board.integrations.fleet.check(machine.id);
    await pass();
    expect(looks()).toEqual([]);
    expect(runs()).toEqual([]);
    const place = board.integrations
      .sailPlaces()
      .find((p) => p.automation === SAIL_ORCHESTRATE && p.projectId === project.id);
    expect(place?.wait).toMatchObject({ reason: "update" });
  });

  it("keeps its answer when the server restarts during the look, whose tools go on answering", async () => {
    const { board, machine, project, runOn, stalled, pass, looks, runs, agent, call } = await setup();
    runOn(machine.id);
    const task = stalled("Stuck");
    let end!: () => void;
    agent.does = () => new Promise((resolve) => (end = resolve));
    const before = pass();
    await expect.poll(() => looks().length).toBe(1);
    const recovered = board.services.sail.recover();
    expect(recovered.reattach).toMatchObject([{ machineId: machine.id }]);
    const ref = `#${board.services.tasks.summary(task.id).number}`;
    expect((await call(looks()[0]!, "get_task", { task: ref })).text).toContain("Stuck");
    // Nothing of what the process that started it knew is left: only the run, and what the job answers.
    const ended = { runner: "headless" as const, result: "Done", output: { summary: "Looked", handover: "Kept" } };
    const { afterRestart } = orchestrate;
    expect(
      typeof afterRestart === "function" && afterRestart(ended, { services: board.services, run: runs()[0]! }),
    ).toMatchObject({
      summary: "Looked over App",
      output: { handover: "Kept", fingerprint: [expect.stringContaining(task.id)] },
    });
    const read = board.integrations.reattach(recovered.reattach);
    end();
    await read;
    await before;
    expect(runs()).toMatchObject([
      {
        status: "succeeded",
        output: { handover: "Watching the stall", fingerprint: [expect.stringContaining(task.id)] },
        needsAttention: false,
      },
    ]);
    expect(looks()).toHaveLength(1);
    expect(board.services.sail.lastHandover(SAIL_ORCHESTRATE, project.id, { own: true })).toBe("Watching the stall");
  });
});

describe("Orchestrate on a machine standing in for a cloud server", () => {
  it("looks over what the machine holds while the server is away, and the server waits an interval after", async () => {
    const { board, runner, machine, runOn, stalled, pass, looks, runs, link, later, sync } = await setup();
    runOn(machine.id);
    const task = stalled("Stuck");
    await pass();
    expect(looks()).toHaveLength(1);
    await board.integrations.fleetSync.handOver(task.id, machine.id, "user");
    await sync();
    await runner.integrations.sailSettled();
    expect(looks()).toHaveLength(1);

    await link(false);
    later(95);
    await pass();
    await runner.integrations.sailSettled();
    expect(looks()).toHaveLength(2);
    const { runTools, prompt } = looks()[1]!;
    // The machine's own tools, over its own tasks: there is no server to ask.
    expect(runTools!.board).not.toHaveProperty("onServer");
    expect(prompt).toContain("You are standing in for the board");
    // Both servers' runs so far, each under a key of its own.
    await link(true);
    await sync();
    stalled("Came meanwhile");
    await pass();
    expect(looks()).toHaveLength(2);
    expect(runs().map((r) => r.machine?.id ?? null)).toEqual([machine.id, null]);

    later(31);
    await sync();
    await pass();
    await runner.integrations.sailSettled();
    expect(looks()).toHaveLength(3);
    expect(looks()[2]!.prompt).toContain(`<machine-handover machine="${machine.name}"`);
    expect(new Set(runs().map((r) => r.dedupeKey)).size).toBe(3);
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

  it("wait out a break in the connection", async () => {
    const { machine, runOn, stalled, pass, agent, call, link, board } = await setup();
    runOn(machine.id);
    const task = stalled("Stuck");
    const ref = `#${board.services.tasks.summary(task.id).number}`;
    const said: Array<{ text: string; isError: boolean }> = [];
    agent.does = async (request) => {
      await link(false);
      const asked = call(request, "get_task", { task: ref });
      await new Promise((resolve) => {
        setTimeout(resolve, 20);
      });
      expect(said).toEqual([]);
      await link(true);
      said.push(await asked);
    };
    await pass();
    expect(said).toMatchObject([{ isError: false, text: expect.stringContaining("Stuck") }]);
  });
});

describe("a session a look asks for", () => {
  const asks =
    (note: string, ref: () => string, said: string[], call: Awaited<ReturnType<typeof setup>>["call"]): Agent =>
    async (request) => {
      said.push((await call(request, "start_task_session", { task: ref(), note })).text);
    };

  it("starts on the machine that holds the task, under its own Sail", async () => {
    const { board, runner, machine, runOn, stalled, pass, agent, call, sync, started } = await setup();
    runOn(machine.id);
    const task = stalled("Stuck");
    await board.integrations.fleetSync.handOver(task.id, machine.id, "user");
    await sync();
    const said: string[] = [];
    agent.does = asks("Finish the form", () => `#${board.services.tasks.summary(task.id).number}`, said, call);
    await pass();
    expect(said[0]).toContain(`Queued for ${machine.name}, which holds the task`);
    await sync();
    await runner.integrations.sailSettled();
    expect(started.filter((r) => r.run.automation === SAIL_TASK_SESSIONS)).toMatchObject([
      { run: { taskId: task.id }, prompt: expect.stringContaining("Finish the form") },
    ]);
  });

  it("takes a task no machine holds to its machine first, and starts there once", async () => {
    const { board, runner, machine, runOn, stalled, pass, agent, call, sync, started, runs } = await setup();
    runOn(machine.id);
    const task = stalled("Stuck");
    const said: string[] = [];
    agent.does = asks("Finish the form", () => `#${board.services.tasks.summary(task.id).number}`, said, call);
    await pass();
    expect(said[0]).toContain("Asked for a new agent session");
    await pass();
    expect(board.services.holds.get(task.id)?.machineId).toBe(machine.id);
    await sync();
    await runner.integrations.sailSettled();
    await sync();
    await runner.integrations.sailSettled();
    await pass();
    expect(started.filter((r) => r.run.automation === SAIL_TASK_SESSIONS)).toMatchObject([
      { run: { taskId: task.id } },
    ]);
    const summaries = runs(SAIL_TASK_SESSIONS).map((r) => `${r.status}: ${r.summary}`);
    expect(summaries.join("\n")).toContain(`to ${machine.name}; its Sail starts the session there`);
    const asked = board.services.tasks
      .detail(task.id)
      .events.filter((e) => e.type === "note" && String(e.payload?.text).startsWith("Orchestrate asked"));
    expect(asked).toHaveLength(1);
  });

  it("starts nothing on a task nobody approved, or with no machine", async () => {
    const { board, machine, project, runOn, stalled, pass, agent, call, started } = await setup();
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

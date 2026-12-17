import { randomUUID } from "node:crypto";
import { SAIL_IMPROVE, SAIL_ORCHESTRATE, type RunMachine } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RUN_TOOLS_PATH } from "../../mcp/runTools.ts";
import { improveRunActor } from "../../sail/automations/improveAutomations.ts";
import type { Runner, RunnerRequest } from "../../sail/types.ts";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { asOwner } from "../../test/signIn.ts";

// Improve automations on Cortex (docs/features/suggestions.md#the-improve-automation): one run per machine that ran an
// automation the user opted in, sent to that machine, whose tools read only that machine's runs and sessions.

const stops: Array<() => void> = [];
const zone = process.env.TZ;
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.useRealTimers();
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
});

const COPIED = { title: "App", remote: "github.com/acme/app", remoteUrl: "https://github.com/acme/app" };
const MINUTE = 60_000;

async function setup() {
  process.env.TZ = "UTC";
  const started: RunnerRequest[] = [];
  /** What the agent of an Improve run does on the machine before it answers. */
  const agent: { does: (request: RunnerRequest) => Promise<void> } = { does: () => Promise.resolve() };
  const sailRunner: Runner = {
    async start(request, update) {
      started.push(request);
      update?.({ runner: "headless", costUsd: 0.1 });
      await agent.does(request);
      return { runner: "headless", result: "Done", output: { summary: "Audited", handover: "Look at reviews" } };
    },
  };
  const pair = await createBoardAndRunner({
    boardRole: "cortex",
    runner: {
      sailRunner,
      runnerHost: {
        logins: {
          find: (command: string) => `/usr/bin/${command}`,
          run: () => Promise.resolve({ code: 0, stdout: '{"loggedIn":true}', stderr: "" }),
        },
      },
    },
  });
  stops.push(pair.stop);
  const { board, runner, machine, clock, setUpFor, sync } = pair;
  vi.useFakeTimers({ toFake: ["Date"] });
  const setTime = (to: Date) => {
    clock.now = to;
    vi.setSystemTime(to);
  };
  // A Monday.
  setTime(new Date("2026-01-05T12:05:00.000Z"));
  const project = board.services.projects.create({ title: "App", repository: "github.com/acme/app" });
  await setUpFor({ id: project.id, ...COPIED });
  await board.integrations.fleet.check(machine.id);
  board.services.settings.update({ providers: [{ id: "claude-code", enabled: true, cliPath: null }] });
  const spare = await pair.addRunner("spare");

  /** A finished run of Orchestrate that went to `on`. */
  const ranOn = (on: RunMachine, error: string) => {
    const run = board.services.sail.record({
      automation: SAIL_ORCHESTRATE,
      candidate: { dedupeKey: `look:${error}`, summary: "Look over App", projectId: project.id },
      dryRun: false,
      sentTo: on,
    })!;
    board.services.sail.finish(run.id, { status: "failed", error });
  };
  /** A task in an epic whose Orchestrate run on `on` failed and asked for the user. */
  const flaggedOn = (on: RunMachine, epicId: string, error: string) => {
    const task = asOwner(() =>
      board.services.tasks.create({ projectId: project.id, title: `Work for ${on.name}`, epicId }),
    );
    const run = board.services.sail.record({
      automation: SAIL_ORCHESTRATE,
      candidate: { dedupeKey: `task:${error}`, summary: "Orchestrate it", taskId: task.id },
      dryRun: false,
      sentTo: on,
    })!;
    board.services.sail.finish(run.id, { status: "failed", error, needsAttention: true });
    return `#${board.services.tasks.summary(task.id).number}`;
  };
  /** A task whose one Claude Code session ran on the machine of that instance. */
  const sessionOn = (title: string, instanceId: string, name: string) => {
    const task = asOwner(() => board.services.tasks.create({ projectId: project.id, title }));
    board.services.links.add(
      task.id,
      {
        agentSession: {
          harness: "claude-code",
          sessionId: randomUUID(),
          cwd: "/work/app",
          machine: { id: instanceId, name },
        },
      },
      "user",
    );
    return `#${board.services.tasks.summary(task.id).number}`;
  };
  /** Calls a tool of the run as its agent on the machine does, while the server polls the machine. */
  const call = async (request: RunnerRequest, name: string, args: Record<string, unknown>) => {
    const { token, revoke } = runner.integrations.runTools.tokens.mint(request.run.id, request.runTools!, MINUTE);
    const progress = { settled: false };
    const answer = Promise.resolve(
      runner.request(RUN_TOOLS_PATH, {
        method: "POST",
        headers: { accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
        json: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
      }),
    ).finally(() => {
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
    return { text: body.result?.content[0]?.text ?? body.error?.message ?? "", isError: body.result?.isError === true };
  };
  const switchOn = () =>
    asOwner(() =>
      board.services.sail.setScope("project", project.id, SAIL_IMPROVE, {
        mode: "on",
        config: { weekday: "1", time: "13:00" },
      }),
    );
  const pass = () => board.integrations.sailSettled();
  const improveRuns = () => board.services.sail.history({ automation: SAIL_IMPROVE, limit: 50 }).runs;
  await sync();
  return {
    ...pair,
    spare,
    started,
    agent,
    project,
    ranOn,
    flaggedOn,
    sessionOn,
    call,
    switchOn,
    pass,
    improveRuns,
    later: (minutes: number) => setTime(new Date(clock.now.getTime() + minutes * MINUTE)),
  };
}

describe("Improve automations on Cortex", () => {
  it("sends one run to each machine that ran an opted-in automation, none while it is opted out", async () => {
    const { board, machine, spare, started, ranOn, switchOn, pass, later, improveRuns } = await setup();
    ranOn({ id: machine.id, name: machine.name }, "Broke on engine");
    ranOn({ id: spare.machine.id, name: spare.machine.name }, "Broke on spare");
    switchOn();
    later(60);
    await pass();
    // Nothing opted in: no machine has anything to review.
    expect(improveRuns()).toEqual([]);

    asOwner(() => board.services.sail.setImprove(SAIL_ORCHESTRATE, true));
    // The spare machine is away: its run waits for it, unrecorded, and goes nowhere else.
    spare.net.up = false;
    await board.integrations.fleet.check(spare.machine.id).catch(() => {});
    await pass();
    expect(improveRuns()).toMatchObject([
      { status: "succeeded", sentTo: { id: machine.id }, summary: "Audited App's runs on engine: no suggestions" },
    ]);
    expect(started).toHaveLength(1);
    expect(started[0]!.prompt).toContain('on the machine "engine"');
    expect(started[0]!.prompt).toContain("- The automations: Orchestrate.");
    expect(board.services.sail.lastHandover(SAIL_IMPROVE, started[0]!.run.projectId!, machine.id)).toBeNull();
  });

  it("can't read another machine's runs or sessions, and writes as its own run", async () => {
    const { board, runner, machine, spare, agent, ranOn, sessionOn, call, switchOn, pass, later, improveRuns } =
      await setup();
    ranOn({ id: machine.id, name: machine.name }, "Broke on engine");
    ranOn({ id: spare.machine.id, name: spare.machine.name }, "Broke on spare");
    const theirs = sessionOn("Spare's work", spare.app.instanceId, "spare");
    const mine = sessionOn("Engine's work", runner.instanceId, "engine");
    asOwner(() => board.services.sail.setImprove(SAIL_ORCHESTRATE, true));
    spare.net.up = false;
    await board.integrations.fleet.check(spare.machine.id).catch(() => {});
    switchOn();
    later(60);
    const said: Record<string, { text: string; isError: boolean }> = {};
    agent.does = async (request) => {
      said.logbook = await call(request, "board_logbook", { since: "7d" });
      said.theirs = await call(request, "get_session_transcript", { task: theirs });
      said.mine = await call(request, "get_session_transcript", { task: mine });
      said.flag = await call(request, "request_attention", { task: mine, message: "Look at the reviews" });
    };
    await pass();
    const [run] = improveRuns();
    expect(run).toMatchObject({ sentTo: { id: machine.id } });
    expect(said.logbook!.text).toContain("Broke on engine");
    expect(said.logbook!.text).not.toContain("Broke on spare");
    expect(said.theirs).toMatchObject({ isError: true });
    expect(said.theirs!.text).toContain("has no Claude Code session that ran on engine");
    // Its own machine's session is looked for there (and isn't found: the test wrote none).
    expect(said.mine!.text).not.toContain("this run reads only those");
    // Its writes are the run's own, which limitRun holds to its cap.
    expect(said.flag!.isError).toBe(false);
    const flagged = board.services.tasks.detail(board.services.tasks.resolveId(mine)).events.at(-1);
    expect(flagged?.actor).toBe(improveRunActor(run!.id));
  });

  it("sees only its own machine's Sail runs in tasks, flags and epics", async () => {
    const { board, machine, spare, agent, project, flaggedOn, call, switchOn, pass, later } = await setup();
    const epic = asOwner(() => board.services.tasks.create({ projectId: project.id, title: "Big", kind: "epic" }));
    const epicRef = `#${board.services.tasks.summary(epic.id).number}`;
    const theirs = flaggedOn({ id: spare.machine.id, name: spare.machine.name }, epic.id, "Broke on spare");
    const mine = flaggedOn({ id: machine.id, name: machine.name }, epic.id, "Broke on engine");
    asOwner(() => board.services.sail.setImprove(SAIL_ORCHESTRATE, true));
    spare.net.up = false;
    await board.integrations.fleet.check(spare.machine.id).catch(() => {});
    switchOn();
    later(60);
    const said: Record<string, string> = {};
    agent.does = async (request) => {
      said.theirs = (await call(request, "get_task", { task: theirs })).text;
      said.mine = (await call(request, "get_task", { task: mine })).text;
      said.overview = (await call(request, "board_overview", {})).text;
      said.list = (await call(request, "list_tasks", { attentionOnly: true })).text;
      said.epic = (await call(request, "epic_overview", { task: epicRef })).text;
      said.epicTask = (await call(request, "get_task", { task: epicRef })).text;
    };
    await pass();
    expect(said.mine).toContain("Broke on engine");
    for (const text of Object.values(said)) expect(text).not.toContain("Broke on spare");
    expect(said.theirs).toContain("Work for spare");
    expect(said.overview).toContain("Broke on engine");
    expect(said.list).toContain("Work for engine");
    expect(said.list).not.toContain("Work for spare");
    // The board itself still sees both.
    expect(board.services.tasks.detail(board.services.tasks.resolveId(theirs)).attention).toMatchObject([
      { kind: "sail", message: "Broke on spare" },
    ]);
  });
});

import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_HARNESSES,
  BRAND,
  implementingThread,
  LAUNCHABLE_HARNESSES,
  planTasksPrompt,
  type AgentHarness,
} from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { fakeMachineT3 } from "../../test/fakeT3Socket.ts";
import { machineProcesses, startedSessions } from "../../test/machineProcesses.ts";
import { asOwner, signInBrowser } from "../../test/signIn.ts";
import { liveAgent } from "../../sail/liveAgent.ts";

// One planning session for several tasks, from the board (ADR 0064): it starts on the machine the owner picks, is linked
// to every task, and leaves where each runs, its status and its approval alone.

const stops: Array<() => void> = [];
afterEach(() => {
  vi.useRealTimers();
  for (const stop of stops.splice(0).toReversed()) stop();
});

const PLAN = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };

async function setup() {
  const t3 = fakeMachineT3();
  stops.push(() => rmSync(t3.t3Home, { recursive: true, force: true }));
  const machineSide = machineProcesses();
  const folder = mkdtempSync(join(tmpdir(), `${BRAND.id}-plan-on-`));
  stops.push(() => rmSync(folder, { recursive: true, force: true }));
  const pair = await createBoardAndRunner({
    boardRole: "cortex",
    runnerT3Home: t3.t3Home,
    runner: { ...t3.overrides, detachedSessions: { platform: "linux", run: machineSide.run } },
  });
  stops.push(pair.stop);
  const { board, runner, machine } = pair;
  const { projects, tasks } = board.services;
  runner.services.settings.update({ t3Token: "tok" });
  const project = projects.create({ title: "App", repository: "github.com/acme/app" });
  const copied = { id: project.id, title: "App", remote: "github.com/acme/app", remoteUrl: null };
  mkdirSync(folder, { recursive: true });
  await runner.services.workingCopies.setCheckout(copied, folder);
  t3.projects.push({ id: "t3-app", title: "App", workspaceRoot: folder });
  await board.integrations.fleet.check(machine.id);
  // Another machine, which holds one of the tasks: it can be planned on engine all the same.
  const laptop = await pair.addRunner("laptop");
  const made = asOwner(() => [
    tasks.create({ projectId: project.id, title: "Shape it" }),
    tasks.create({ projectId: project.id, title: "Ship it" }),
    tasks.create({ projectId: project.id, title: "Held elsewhere" }),
  ]);
  // The agent that made this one wasn't the owner: it waits for their yes, and goes on waiting.
  made.push(tasks.create({ projectId: project.id, title: "From an agent" }));
  board.services.holds.place(made[2]!.id, laptop.machine.id, "user");
  const owner = (await signInBrowser(board)).request;
  const at = `/api/projects/${project.id}/planning`;
  const refs = made.map((t) => t.id);
  const sessionInput = (more: object = {}) => ({
    machineId: machine.id,
    tasks: refs,
    harness: "claude-code",
    prompt: "Plan them",
    model: null,
    effort: null,
    permissions: "default",
    ...more,
  });
  const threadInput = (more: object = {}) => ({
    machineId: machine.id,
    tasks: refs,
    commandId: randomUUID(),
    threadId: randomUUID(),
    prompt: "Plan them",
    modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5", options: [] },
    runtimeMode: "full-access",
    ...more,
  });
  const startSession = (more: object = {}, request = owner) =>
    request(`${at}/sessions`, { method: "POST", json: sessionInput(more) });
  const startThread = (more: object = {}) => owner(`${at}/t3-threads`, { method: "POST", json: threadInput(more) });
  /** What a start must leave as it was. */
  const standing = () =>
    made.map(({ id }) => {
      const { status, runOn, gate } = tasks.summary(id);
      return { status, runOn, gate, held: board.services.holds.get(id) };
    });
  const launches = () => t3.socket.sent.filter((f) => f.tag === "orchestration.launchThread");
  const linksOf = (id: string) => tasks.summary(id).links;
  const started = () => [...startedSessions(machineSide.ran), ...launches()];
  /** What the last session's tmux runs: its CLI's command line, with the first message. */
  const lastScript = () => readFileSync(startedSessions(machineSide.ran).at(-1)!.args.at(-1)!, "utf8");
  return {
    ...pair,
    t3,
    project,
    tasks: made,
    linksOf,
    owner,
    at,
    laptop,
    startSession,
    startThread,
    standing,
    started,
    lastScript,
  };
}

const errorOf = async (res: Response) => ((await res.json()) as { error: { message: string } }).error.message;

describe("a planning session for several tasks, started on a machine", () => {
  it("links every CLI's session to each task, or has it link itself, and changes nothing else", async () => {
    const { linksOf, tasks, startSession, standing, started } = await setup();
    const before = standing();
    for (const [n, harness] of LAUNCHABLE_HARNESSES.entries()) {
      const res = await startSession({ harness });
      expect(res.status).toBe(201);
      const result = (await res.json()) as { command: string; detached: { machine: string } };
      expect(result).toMatchObject({ detached: { machine: "engine" }, unlinked: [] });
      expect(started()).toHaveLength(n + 1);
    }
    expect(standing()).toEqual(before);
    // Codex and Antigravity pick their own ids, so they link themselves.
    const own: AgentHarness[] = ["claude-code"];
    for (const { id } of tasks) {
      const linked = linksOf(id).flatMap((l) => (l.kind === "agent_session" ? [l] : []));
      expect(linked.map((l) => l.ref.harness).filter((h) => own.includes(h))).toEqual(own);
      expect(linked.every((l) => l.ref.machine?.name === "engine" && l.label?.startsWith("Planning #1"))).toBe(true);
    }
  });

  it("has a CLI that picks its own id link itself to every task with the call its message says, by its terminal", async () => {
    const { runner, project, tasks, linksOf, startSession, lastScript } = await setup();
    const own = LAUNCHABLE_HARNESSES.filter((h) => !AGENT_HARNESSES[h].presetSessionId);
    expect(own).not.toHaveLength(0);
    for (const harness of own) {
      const skill = { source: "builtin" as const };
      const asked = { project, tasks, skill, boardUrl: "http://board", startedIn: harness };
      // As the board writes it, and one the user wrote anew: each says it goes inside agentSession, where the tool takes it.
      for (const [prompt, tells] of [
        [planTasksPrompt(asked), /link\(task, agentSession: \{[^}]*, launch: "([a-z0-9]+)"\}, label: "/],
        ["Plan them", /put launch: "([a-z0-9]+)" inside agentSession/],
      ] as const) {
        const { detached, cwd } = (await (await startSession({ harness, prompt })).json()) as {
          detached: { tmux: string };
          cwd: string;
        };
        const launch = tells.exec(lastScript())?.[1];
        expect(launch).toBeDefined();
        const sessionId = randomUUID();
        for (const { id } of tasks) {
          const res = await runner.request("/mcp", {
            method: "POST",
            headers: { accept: "application/json, text/event-stream" },
            json: {
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name: "link", arguments: { task: id, agentSession: { harness, sessionId, cwd, launch } } },
            },
          });
          expect(await res.text()).toContain("Linked to");
          const link = linksOf(id).find((l) => l.kind === "agent_session" && l.ref.sessionId === sessionId);
          expect(link).toMatchObject({ ref: { tmux: detached.tmux } });
        }
      }
    }
  });

  it("links one T3 Code thread to each task, the same one when its start is asked for again", async () => {
    const { linksOf, tasks, startThread, standing, started } = await setup();
    const before = standing();
    const commandId = randomUUID();
    const first = (await (await startThread({ commandId })).json()) as { thread: { threadId: string } };
    await expect((await startThread({ commandId })).json()).resolves.toMatchObject({
      thread: { threadId: first.thread.threadId },
      unlinked: [],
    });
    expect(started()).not.toHaveLength(0);
    for (const { id } of tasks) {
      expect(linksOf(id).flatMap((l) => (l.kind === "t3_thread" ? [l.ref.threadId] : []))).toEqual([
        first.thread.threadId,
      ]);
      // A chat about all of them, which gets no single task's work.
      expect(implementingThread({ links: linksOf(id) })).toBeNull();
    }
    expect(standing()).toEqual(before);
  });

  it("goes on with the tasks it could be linked to, and names the others", async () => {
    const { board, tasks, startSession } = await setup();
    const add = board.services.links.add.bind(board.services.links);
    vi.spyOn(board.services.links, "add").mockImplementation((taskId, ...rest) => {
      if (taskId === tasks[1]!.id) throw new Error("disk full");
      return add(taskId, ...rest);
    });
    const res = await startSession();
    expect(res.status).toBe(201);
    await expect(res.json()).resolves.toMatchObject({ unlinked: ["#2"] });
  });

  it("is refused to an agent, whatever it asks", async () => {
    const { board, at, machine, startSession, started } = await setup();
    // `board.request` is an agent's credential on Cortex.
    expect((await startSession({}, board.request as never)).status).toBe(403);
    for (const options of ["t3-options", "session-options"]) {
      expect((await board.request(`${at}/${options}?machineId=${machine.id}`)).status).toBe(403);
    }
    expect(started()).toEqual([]);
  });

  it("starts nothing when a task can't be planned with the others", async () => {
    const { board, project, tasks, startSession, startThread, started } = await setup();
    const other = board.services.projects.create({ title: "Other", repository: "github.com/acme/other" });
    const [elsewhere, planned] = asOwner(() => [
      board.services.tasks.create({ projectId: other.id, title: "Elsewhere" }),
      board.services.tasks.create({ projectId: project.id, title: "Planned already", plan: PLAN }),
    ]);
    for (const start of [startSession, startThread]) {
      const res = await start({ tasks: [tasks[0]!.id, elsewhere.id, planned.id] });
      expect(res.status).toBe(400);
      const message = await errorOf(res);
      expect(message).toContain("#5 is in another project");
      expect(message).toContain("#6");
    }
    expect(started()).toEqual([]);
  });

  it("starts nothing on a machine that is too old, has no folder of the project's or is away", async () => {
    const { board, machine, laptop, net, link, startSession, startThread, started } = await setup();
    const refusals = async (more: object = {}) =>
      Promise.all([startSession(more), startThread(more)].map(async (res) => errorOf(await res)));
    for (const message of await refusals({ machineId: laptop.machine.id })) expect(message).toContain("laptop");
    net.rewrite = async (path, res) => {
      if (path !== "/machine/descriptor") return res;
      const told = (await res.json()) as { capabilities: string[] };
      return Response.json({ ...told, capabilities: told.capabilities.filter((c) => c !== "planningSessions") });
    };
    await board.integrations.fleet.check(machine.id);
    for (const message of await refusals()) expect(message).toContain("update it first");
    net.rewrite = null;
    await link(false);
    for (const message of await refusals()) expect(message).toContain("can't be reached");
    expect(started()).toEqual([]);
  });

  it("opens again where it ran, until its task has started on another machine", async () => {
    const { board, linksOf, machine, tasks, laptop, owner, startSession } = await setup();
    await startSession();
    const open = (task: { id: string }) => {
      const link = linksOf(task.id).find((l) => l.kind === "agent_session")!;
      return owner(`/api/links/${link.id}/resume`, { method: "POST", json: {} });
    };
    // One no machine holds, and one laptop holds and hasn't started.
    for (const task of [tasks[0]!, tasks[2]!]) {
      const res = await open(task);
      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toMatchObject({ detached: { machine: machine.name } });
    }
    const held = tasks[2]!.id;
    expect(board.services.holds.get(held)?.machineId).toBe(laptop.machine.id);
    asOwner(() => {
      board.services.plans.setPlan(held, PLAN, "user");
      board.services.tasks.move(held, { status: "in_progress" }, "user");
    });
    const refused = await open(tasks[2]!);
    expect(refused.status).toBe(409);
    expect(await errorOf(refused)).toContain("has started and isn't there");
  });
});

describe("the chat of a planning session, linked to several Backlog tasks", () => {
  it("notifies once when it waits, and lets Sail start a task planned in it once it is done", async () => {
    const { board, runner, machine, tasks, linksOf, startThread } = await setup();
    await startThread();
    const says = vi.spyOn(runner.integrations, "linkStatus");
    const read = async (status: "working" | "input" | "done") => {
      const at = Date.now() + 5 * 60_000;
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(at);
      says.mockImplementation((body) =>
        Promise.resolve({
          sessions: [],
          environmentId: "env-engine",
          threads: body.threads.map((threadId) => ({ threadId, snapshot: { title: "Planning", status } })),
        }),
      );
      await board.integrations.fleetSync.handBackFinished(machine.id);
    };
    const waiting = () => board.services.notifications.list({ kind: "thread_waiting" }).items;
    // One that has started elsewhere is read there too, as nothing was heard of its chat yet.
    const begun = tasks[2]!.id;
    asOwner(() => {
      board.services.plans.setPlan(begun, PLAN, "user");
      board.services.tasks.move(begun, { status: "in_progress" }, "user");
    });
    await read("working");
    expect(linksOf(begun)).toMatchObject([{ kind: "t3_thread", snapshot: { status: "working" } }]);
    await read("input");
    expect(waiting()).toHaveLength(1);
    expect(waiting()[0]!.body).toContain("+1 more");
    // Planned in the chat, which goes on with the others.
    const first = tasks[0]!.id;
    asOwner(() => {
      board.services.plans.setPlan(first, PLAN, "user");
      board.services.tasks.move(first, { status: "planned" }, "user");
    });
    await read("working");
    expect(liveAgent(board.services, first)).toContain("is still working");
    await read("done");
    expect(liveAgent(board.services, first)).toBeNull();
  });
});

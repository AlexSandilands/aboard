import type { StartSessionResult, StartT3ThreadInput } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import type { LaunchSpec } from "../terminal.ts";
import type { SpawnSsh } from "./ssh.ts";

// Hand-over at launch (ADR 0020): a session from the hand-off window on a Backlog task set to run on a machine hands
// the task there first, then starts through the routes a held task's sessions take.

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

/** A board and an "engine" runner; `sshOut` is what the board's ssh check of the machine prints. */
async function setup(sshOut = "checked\n") {
  const spawned: LaunchSpec[] = [];
  const spawn: SpawnSsh = () => ({
    onStdout: (listener) => queueMicrotask(() => listener(sshOut)),
    onStderr: () => {},
    exit: new Promise((resolve) => setTimeout(() => resolve({ code: 0 }), 0)),
    kill: () => {},
  });
  const pair = await createBoardAndRunner({
    remotes: { "/work/app": "git@github.com:acme/app.git" },
    board: {
      machines: { spawn },
      terminalHost: () => ({ platform: "linux", env: {}, readFile: () => null, which: () => "/usr/bin/xterm" }),
      spawnTerminal: (spec) => {
        spawned.push(spec);
        return Promise.resolve();
      },
    },
  });
  stops.push(pair.stop);
  const { board, machine } = pair;
  const project = board.services.projects.create({ title: "App", workspaceRoot: "/work/app" });
  const backlog = board.services.tasks.create({ projectId: project.id, title: "Shape it" });
  const planned = board.services.tasks.create({
    projectId: project.id,
    title: "Ship it",
    plan: { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] },
  });
  for (const task of [backlog, planned]) board.services.tasks.setRunOn(task.id, machine.id, "user");
  return { ...pair, backlog, planned, spawned };
}

const planSession = {
  harness: "claude-code",
  mode: "plan",
  prompt: "Plan it",
  model: null,
  workspace: { mode: "current" },
};

describe("a session on a Backlog task set to run on a machine", () => {
  it("hands the task over, then runs there: Plan with me on engine plans it on engine", async () => {
    const { board, backlog, machine, spawned, sync } = await setup();
    expect(board.services.tasks.summary(backlog.id).status).toBe("backlog");
    // The dialog's options are the machine's, as for a task it holds.
    const options = await board.request(`/api/tasks/${backlog.id}/session-launch-options`);
    expect(await options.json()).toMatchObject({ machine: { name: "engine" }, taskBranches: [] });

    const res = await board.request(`/api/tasks/${backlog.id}/sessions`, { method: "POST", json: planSession });
    expect(res.status).toBe(201);
    expect((await res.json()) as StartSessionResult).toMatchObject({ launched: true, error: null });

    expect(board.services.holds.get(backlog.id)).toMatchObject({ machineId: machine.id });
    expect(JSON.stringify(spawned.at(-1))).toContain("tmux new-session -A");
    await sync();
    const link = board.services.tasks.detail(backlog.id).links.find((l) => l.kind === "agent_session");
    expect(link?.kind === "agent_session" && link.ref.machine?.name).toBe("engine");
    // Still in Backlog: planning it moves it on, there.
    expect(board.services.tasks.summary(backlog.id).status).toBe("backlog");
  });

  it("takes the task back when the session can't start once it is there, and says so", async () => {
    const { board, backlog } = await setup("no-tmux\nchecked\n");
    const res = await board.request(`/api/tasks/${backlog.id}/sessions`, { method: "POST", json: planSession });
    expect(res.status).toBe(400);
    const { error } = (await res.json()) as { error: { message: string } };
    expect(error.message).toContain(`#${backlog.number} was taken back from engine.`);
    expect(board.services.holds.get(backlog.id)).toBeNull();
    const kinds = board.services.tasks.detail(backlog.id).events.map((e) => e.type);
    expect(kinds).toEqual(expect.arrayContaining(["handed_over", "released"]));
  });

  it("isn't handed over to a machine whose T3 Code can't start the thread", async () => {
    const { board, backlog } = await setup();
    const start: StartT3ThreadInput = {
      prompt: "Plan it",
      modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5", options: [] },
      runtimeMode: "full-access",
      workspace: { mode: "current" },
    };
    // The runner's T3 Code isn't running in the test.
    await expect(board.integrations.startT3Thread(backlog.id, start, "user")).rejects.toThrow(
      "T3 Code isn't running on engine",
    );
    await expect(board.integrations.t3LaunchOptions(backlog.id)).rejects.toThrow("T3 Code isn't running on engine");
    expect(board.services.holds.get(backlog.id)).toBeNull();
  });

  it("answers the machine's T3 options for a project it has, by the board's id", async () => {
    const { board, runner, machine, planned, backlog } = await setup();
    const project = board.services.projects.get(backlog.projectId);
    // The runner has the project once one of its tasks was there.
    await board.integrations.machineSync.handOver(planned.id, machine.id, "user");
    // It doesn't hold this task: it is asked by project, and its own T3 Code says it isn't running.
    await expect(
      runner.integrations.runnerHost.interactive.t3({
        op: "projectOptions",
        projectId: project.id,
        task: { labels: [], suggestedModel: null },
      }),
    ).rejects.toThrow("T3 Code is not running");
    await expect(
      runner.integrations.runnerHost.interactive.t3({
        op: "projectOptions",
        projectId: "not-a-project",
        task: { labels: [], suggestedModel: null },
      }),
    ).rejects.toThrow("isn't set up on");
  });
});

describe("a session on a Planned task set to run on a machine", () => {
  it("isn't handed over at launch: Autopilot's Start planned does that", async () => {
    const { board, planned } = await setup();
    const options = await board.request(`/api/tasks/${planned.id}/session-launch-options`);
    expect(((await options.json()) as { machine: unknown }).machine).toBeNull();
    await board.request(`/api/tasks/${planned.id}/sessions`, { method: "POST", json: planSession });
    expect(board.services.holds.get(planned.id)).toBeNull();
  });
});

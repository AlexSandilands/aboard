import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_HARNESSES, BRAND, LAUNCHABLE_HARNESSES, type AgentHarness, type CopiedProject } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { fakeMachineT3 } from "../../test/fakeT3Socket.ts";
import { machineProcesses, startedSessions } from "../../test/machineProcesses.ts";

// The runner's side of one planning session for several tasks (ADR 0064): started in the project's own folder, by the
// board's project, as the machine needn't hold any of the tasks.

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

const tempFolder = () => {
  const dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-planning-`));
  stops.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

async function setup(found?: string) {
  const t3 = fakeMachineT3();
  stops.push(() => rmSync(t3.t3Home, { recursive: true, force: true }));
  const machineSide = machineProcesses(found);
  const pair = await createBoardAndRunner({
    boardRole: "cortex",
    runnerT3Home: t3.t3Home,
    runner: { ...t3.overrides, detachedSessions: { platform: "linux", run: machineSide.run } },
  });
  stops.push(pair.stop);
  pair.runner.services.settings.update({ t3Token: "tok" });
  const { interactive } = pair.runner.integrations.runnerHost;
  // A project keyed by its folder on the machine, which has run none of its tasks: it is sent with the start.
  const folder = tempFolder();
  const project: CopiedProject = { id: "notes", title: "Notes", remote: null, remoteUrl: null, folder };
  const plan = (harness: AgentHarness, more: object = {}) => {
    const sessionId = AGENT_HARNESSES[harness].presetSessionId ? randomUUID() : null;
    return interactive.detached({
      op: "plan",
      projectId: project.id,
      project,
      taskIds: ["a", "b", "c"],
      harness,
      sessionId,
      label: "Planning #1, #2, #3",
      tmux: `plan-${harness}`,
      start: { model: null, effort: null, permissions: "default", prompt: "Plan them" },
      actor: "user",
      ...more,
    });
  };
  return { ...pair, ...machineSide, t3, interactive, folder, project, plan };
}

describe("a planning session on a machine", () => {
  it("starts every offered CLI in the project's own folder", async () => {
    const { ran, plan, folder } = await setup();
    for (const harness of LAUNCHABLE_HARNESSES) {
      await expect(plan(harness)).resolves.toMatchObject({
        cwd: folder,
        branch: null,
        session: AGENT_HARNESSES[harness].presetSessionId ? { harness, cwd: folder, tmux: `plan-${harness}` } : null,
      });
      expect(startedSessions(ran).at(-1)!.args).toEqual(expect.arrayContaining(["-s", `plan-${harness}`]));
    }
  });

  it("starts nothing without the CLI or the project's folder", async () => {
    const { ran, plan } = await setup("tmux\t/usr/bin/tmux");
    await expect(plan("codex")).rejects.toThrow("Codex");
    const other = await setup();
    await expect(other.plan("codex", { projectId: "app", project: undefined })).rejects.toThrow(
      "That project isn't set up on engine",
    );
    expect([...startedSessions(ran), ...startedSessions(other.ran)]).toEqual([]);
  });

  it("gives its terminal once to each of its tasks, and only to the session that linked itself first", async () => {
    const { interactive, plan, folder } = await setup();
    const launch = "a".repeat(18);
    await plan("codex", { launch });
    const sessionId = randomUUID();
    const terminal = (taskId: string, id = sessionId) =>
      interactive.terminalFor({ taskId, harness: "codex", sessionId: id, cwd: folder, launch });
    expect(terminal("another task")).toBeNull();
    expect(terminal("a")).toBe("plan-codex");
    expect(terminal("a")).toBeNull();
    expect(terminal("b", randomUUID())).toBeNull();
    expect([terminal("b"), terminal("c")]).toEqual(["plan-codex", "plan-codex"]);
    expect(terminal("c")).toBeNull();
  });

  it("starts one T3 Code thread in the project's checkout, the same one when it is asked again", async () => {
    const { t3, interactive, folder, project } = await setup();
    t3.projects.push({ id: "t3-notes", title: "Notes", workspaceRoot: folder });
    const request = (more: object = {}) => ({
      op: "plan",
      projectId: project.id,
      project,
      taskIds: ["a", "b"],
      input: {
        commandId: "2f0c7b52-63f5-4d35-8d4b-0c1d9d2f7a11",
        prompt: "Plan them",
        title: "Planning #1, #2",
        modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5", options: [] },
        runtimeMode: "full-access",
      },
      actor: "user",
      ...more,
    });
    const first = await interactive.t3(request());
    expect(first).toMatchObject({ thread: { environmentId: "env-engine", machine: { name: "engine" } } });
    await expect(interactive.t3(request())).resolves.toEqual(first);
    expect(t3.socket.sent.find((f) => f.tag === "orchestration.launchThread")?.payload).toMatchObject({
      projectId: "t3-notes",
      title: "Planning #1, #2",
      workspaceStrategy: { type: "root" },
    });
    await expect(interactive.t3(request({ projectId: "app", project: undefined }))).rejects.toThrow(
      "That project isn't set up on engine",
    );
  });
});

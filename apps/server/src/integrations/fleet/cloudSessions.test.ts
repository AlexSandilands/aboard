import { AGENT_HARNESSES, LAUNCHABLE_HARNESSES, type AgentHarness, type StartSessionInput } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { asRequester } from "../../services/requester.ts";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { asOwner } from "../../test/signIn.ts";
import type { ProcessAnswer } from "./detachedSessions.ts";

// CLI sessions on a cloud board's task (docs/features/agent-sessions.md#started-by-a-cloud-board): the board has no
// terminal, so the machine with the task starts the CLI by itself, detached in tmux, and the user attaches there.

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

const ALL_FOUND = ["tmux", ...LAUNCHABLE_HARNESSES.map((h) => AGENT_HARNESSES[h].cli)]
  .map((c) => `${c}\t/usr/bin/${c}`)
  .join("\n");

const PLAN = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };

/** The machine's processes: a login shell that finds `found`, and tmux with no session until one starts. */
function machineProcesses(found = ALL_FOUND) {
  const ran: Array<{ file: string; args: readonly string[] }> = [];
  const sessions = new Map<string, "running" | "ended">();
  const run = (file: string, args: readonly string[]): Promise<ProcessAnswer> => {
    ran.push({ file, args });
    const ok = (stdout = ""): Promise<ProcessAnswer> => Promise.resolve({ code: 0, stdout, stderr: "" });
    if (file === "sh") return ok(found);
    const tmux = file === "systemd-run" ? args.slice(args.indexOf("/usr/bin/tmux") + 1) : args;
    const name = (target: string | undefined) => target?.replace(/^=/, "") ?? "";
    switch (tmux[0]) {
      case "has-session":
        return sessions.has(name(tmux[2])) ? ok() : Promise.resolve({ code: 1, stdout: "", stderr: "no session" });
      case "show-options":
        return ok(sessions.get(name(tmux[3])) === "ended" ? "1\n" : "");
      case "kill-session":
        sessions.delete(name(tmux[2]));
        return ok();
      case "new-session":
        sessions.set(tmux[tmux.indexOf("-s") + 1]!, "running");
        return ok();
      default:
        return ok();
    }
  };
  return { ran, sessions, run };
}

async function setup(found?: string) {
  const machineSide = machineProcesses(found);
  const pair = await createBoardAndRunner({
    boardRole: "cortex",
    runner: { detachedSessions: { platform: "linux", run: machineSide.run } },
  });
  stops.push(pair.stop);
  const { board, machine } = pair;
  const project = board.services.projects.create({
    title: "App",
    repository: "github.com/acme/app",
  });
  const task = asOwner(() =>
    board.services.tasks.create({
      projectId: project.id,
      title: "Ship it",
      plan: PLAN,
    }),
  );
  // The user chose the project's folder on the machine; nothing of the task goes there (ADR 0042).
  const remote = "github.com/acme/app";
  await pair.setUpFor({
    id: project.id,
    title: project.title,
    remote,
    remoteUrl: `https://${remote}`,
  });
  await board.integrations.fleet.check(machine.id);
  await asOwner(() => board.integrations.fleetSync.handOver(task.id, machine.id, "user"));
  const input = (harness: AgentHarness = "claude-code"): StartSessionInput => ({
    harness,
    mode: "work",
    prompt: "Do the work",
    model: null,
    workspace: { mode: "current" },
  });
  const start = (harness?: AgentHarness) =>
    asOwner(() => board.integrations.startSession(task.id, input(harness), "user"));
  return { ...pair, ...machineSide, project, task, input, start };
}

const started = (ran: Array<{ file: string; args: readonly string[] }>) =>
  ran.filter((r) => r.args.includes("new-session"));

describe("a CLI session on a cloud board's task", () => {
  it("starts on the machine holding it, in a scope of its own, for every offered CLI", async () => {
    const { board, runner, task, ran, start, sync } = await setup();
    for (const harness of LAUNCHABLE_HARNESSES) {
      const result = await start(harness);
      const tmux = result.detached?.tmux;
      expect(result).toMatchObject({ launched: true, detached: { machine: "engine" } });
      expect(result.command).toBe(`tmux attach -t ${tmux}`);
      const last = started(ran).at(-1)!;
      expect(last.file).toBe("systemd-run");
      expect(last.args).toEqual(expect.arrayContaining(["--user", "--scope", "-d", "-s", tmux]));
      // A CLI that takes the board's id is linked by the machine; one that picks its own links itself.
      expect(result.linkId !== null).toBe(AGENT_HARNESSES[harness].presetSessionId);
    }
    await sync();
    const links = board.services.tasks.detail(task.id).links.filter((l) => l.kind === "agent_session");
    expect(links.length).toBe(LAUNCHABLE_HARNESSES.filter((h) => AGENT_HARNESSES[h].presetSessionId).length);
    for (const link of links) {
      expect(link.kind === "agent_session" && link.ref).toMatchObject({ machine: { name: "engine" } });
      expect(link.kind === "agent_session" && link.ref.tmux).toMatch(/^[\w-]+$/);
    }
    // Linked on Cortex alone: the machine keeps no copy of the task.
    expect(() => runner.services.tasks.summary(task.id)).toThrow("Task not found");
  });

  it("fills the launch dialog from the machine: its folder, branches and CLIs", async () => {
    const { board, runner, task } = await setup(`tmux\t/usr/bin/tmux\nclaude\t/usr/bin/claude`);
    const options = await asOwner(() => board.integrations.sessionLaunchOptions(task.id));
    const root = runner.services.projects.list().find((p) => p.title === "App")?.workspaceRoot;
    expect(options.workspaceRoot).toBe(root);
    expect(root).toBeTruthy();
    expect(options.machine).toEqual({ name: "engine" });
    expect(options.clis.find((c) => c.harness === "claude-code")).toMatchObject({ available: true });
    expect(options.clis.find((c) => c.harness === "codex")).toMatchObject({
      available: false,
      reason: expect.stringContaining("isn't installed on engine"),
    });
  });

  it("says why a machine without tmux can't, and makes nothing there", async () => {
    const { board, task, ran, start } = await setup("claude\t/usr/bin/claude");
    await expect(start()).rejects.toThrow("On engine: tmux isn't installed on engine");
    expect(started(ran)).toEqual([]);
    expect(board.services.tasks.detail(task.id).links.filter((l) => l.kind === "agent_session")).toEqual([]);
    const options = await asOwner(() => board.integrations.sessionLaunchOptions(task.id));
    expect(options.clis.every((c) => !c.available && c.reason?.includes("tmux"))).toBe(true);
  });

  it("asks a machine from before this to update", async () => {
    const { board, task, net, start } = await setup();
    net.rewrite = async (path, res) => {
      if (path !== "/machine/descriptor") return res;
      const descriptor = (await res.json()) as { capabilities: string[] };
      return Response.json({
        ...descriptor,
        capabilities: descriptor.capabilities.filter((c) => c !== "detachedSessions"),
      });
    };
    await board.integrations.fleet.check(board.services.fleet.list()[0]!.id);
    await expect(start()).rejects.toThrow(
      "engine runs a version that can't start a session by itself; update it first",
    );
    const options = await asOwner(() => board.integrations.sessionLaunchOptions(task.id));
    expect(options.clis[0]?.reason).toMatch(/update it first/);
  });

  it("refuses anyone but the owner, and a task with no machine", async () => {
    const { board, project, task, input } = await setup();
    const agent = { kind: "client" as const, id: "agent", name: "An agent" };
    await expect(
      asRequester(agent, () => board.integrations.startSession(task.id, input(), "agent")),
    ).rejects.toMatchObject({ code: "NEEDS_APPROVAL" });
    const nowhere = asOwner(() => board.services.tasks.create({ projectId: project.id, title: "Nowhere" }));
    await expect(asOwner(() => board.integrations.startSession(nowhere.id, input(), "user"))).rejects.toMatchObject({
      code: "NEEDS_RUNNER",
      message: expect.stringContaining("Choose a connected machine under Run on first"),
    });
    await expect(
      asOwner(() => board.integrations.startPlanningSession(project.id, {} as never, "user")),
    ).rejects.toMatchObject({ code: "NEEDS_RUNNER" });
  });

  it("links the session the machine started on Cortex, from the machine's answer", async () => {
    const { board, task, ran, start } = await setup();
    const result = await start();
    expect(started(ran).length).toBe(1);
    const link = board.services.tasks.detail(task.id).links.find((l) => l.id === result.linkId);
    expect(link).toMatchObject({
      kind: "agent_session",
      ref: { machine: { name: "engine" } },
    });
  });

  it("opens again: left running in tmux, resumed there once it ended, the owner's alone", async () => {
    const { board, ran, sessions, start, sync } = await setup();
    const result = await start();
    await sync();
    const linkId = result.linkId!;
    const tmux = result.detached!.tmux;

    const open = () => asOwner(() => board.integrations.resumeSession(linkId, { mode: "resume" }));
    await expect(open()).resolves.toMatchObject({
      launched: true,
      command: `tmux attach -t ${tmux}`,
      detached: { machine: "engine", tmux, state: "running" },
    });
    expect(started(ran).length).toBe(1);

    sessions.set(tmux, "ended");
    await expect(open()).resolves.toMatchObject({ detached: { state: "resumed" } });
    const resumed = started(ran).at(-1)!;
    expect(resumed.args).toEqual(expect.arrayContaining(["-s", tmux]));
    expect(ran.some((r) => r.args.includes("kill-session"))).toBe(true);

    // Copy command attaches to it there; a fork is pasted there by hand.
    expect(board.integrations.resumeCommand(linkId, "resume").command).toBe(`tmux attach -t ${tmux}`);
    await expect(asOwner(() => board.integrations.resumeSession(linkId, { mode: "fork" }))).rejects.toMatchObject({
      code: "NEEDS_RUNNER",
    });
    await expect(
      asRequester({ kind: "client", id: "agent", name: "An agent" }, () =>
        board.integrations.resumeSession(linkId, { mode: "resume" }),
      ),
    ).rejects.toMatchObject({ code: "NEEDS_APPROVAL" });
  });
});

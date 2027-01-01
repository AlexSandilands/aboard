import { type StartSessionResult } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import type { LaunchSpec } from "../../integrations/terminal.ts";
import type { ProcessAnswer } from "../runner/detachedSessions.ts";
import { asOwner, signInBrowser } from "../../test/signIn.ts";

// Hand-over at launch (ADR 0020): a session from the hand-off window on a Backlog task set to run on a machine hands
// the task there first, then starts through the routes a held task's sessions take: detached in tmux there.

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

/** The machine's processes: a login shell that finds tmux and claude, and tmux with no session until one starts. */
function machineProcesses() {
  const ran: Array<{ file: string; args: readonly string[] }> = [];
  const run = (file: string, args: readonly string[]): Promise<ProcessAnswer> => {
    ran.push({ file, args });
    const ok = (stdout = ""): Promise<ProcessAnswer> => Promise.resolve({ code: 0, stdout, stderr: "" });
    if (file === "sh") return ok("tmux\t/usr/bin/tmux\nclaude\t/usr/bin/claude");
    const tmux = file === "systemd-run" ? args.slice(args.indexOf("/usr/bin/tmux") + 1) : args;
    return tmux[0] === "has-session" ? Promise.resolve({ code: 1, stdout: "", stderr: "no session" }) : ok();
  };
  return { ran, run };
}

/** A board and an "engine" runner. */
async function setup() {
  const spawned: LaunchSpec[] = [];
  const machineSide = machineProcesses();
  const pair = await createBoardAndRunner({
    runner: { detachedSessions: { platform: "linux", run: machineSide.run } },
    board: {
      terminalHost: () => ({
        platform: "linux",
        env: {},
        readFile: () => null,
        which: () => "/usr/bin/xterm",
      }),
      spawnTerminal: (spec) => {
        spawned.push(spec);
        return Promise.resolve();
      },
    },
  });
  stops.push(pair.stop);
  const { board, machine } = pair;
  const remote = "github.com/acme/app";
  const project = board.services.projects.create({
    title: "App",
    repository: remote,
  });
  // The user chooses the project's folder on the machine first (ADR 0019).
  await pair.setUpFor({
    id: project.id,
    title: "App",
    remote,
    remoteUrl: `https://${remote}`,
  });
  await board.integrations.fleet.check(machine.id);
  // The owner makes the tasks, which approves them, and starts sessions from their signed-in browser.
  const { backlog, planned } = asOwner(() => {
    const made = {
      backlog: board.services.tasks.create({
        projectId: project.id,
        title: "Shape it",
      }),
      planned: board.services.tasks.create({
        projectId: project.id,
        title: "Ship it",
        plan: { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] },
      }),
    };
    for (const task of Object.values(made)) board.services.tasks.setRunOn(task.id, machine.id, "user");
    return made;
  });
  const owner = (await signInBrowser(board)).request;
  /** The sessions started on the machine. */
  const startedThere = () => machineSide.ran.filter((r) => r.args.includes("new-session"));
  return { ...pair, backlog, planned, spawned, startedThere, owner };
}

const planSession = {
  harness: "claude-code",
  mode: "plan",
  prompt: "Plan it",
  model: null,
  workspace: { mode: "current" },
};

describe("a session on a Backlog task set to run on a machine", () => {
  type Setup = Awaited<ReturnType<typeof setup>>;
  const launch = (s: Setup) => s.owner(`/api/tasks/${s.backlog.id}/sessions`, { method: "POST", json: planSession });
  const pickHere = (s: Setup) =>
    s.owner(`/api/tasks/${s.backlog.id}/run-on`, { method: "PUT", json: { runOn: "here", handOver: true } });
  const errorOf = async (res: Response) => ((await res.json()) as { error: { message: string } }).error.message;

  it("starts there once, and refuses another launch or machine until it has", async () => {
    const s = await setup();
    const { board, backlog, machine, net } = s;
    const gate = () => {
      let open!: () => void;
      const opened = new Promise<void>((resolve) => (open = resolve));
      let reach!: () => void;
      const reached = new Promise<void>((resolve) => (reach = resolve));
      return { open, opened, reach, reached };
    };
    // Held as the task is handed over, and again with the task on the machine, as its session starts there.
    const [handing, starting] = [gate(), gate()];
    const sync = board.integrations.fleetSync;
    const handOver = sync.handOver.bind(sync);
    vi.spyOn(sync, "handOver").mockImplementationOnce(async (...args) => {
      handing.reach();
      await handing.opened;
      handed = true;
      return handOver(...args);
    });
    let handed = false;
    net.arriving = async (path) => {
      // Nobody but the first launch gets here, once its task is handed over: one that got past the guard isn't held.
      if (!handed || !path.endsWith("/sessions")) return;
      starting.reach();
      await starting.opened;
    };
    const first = launch(s);
    for (const during of [handing, starting]) {
      await during.reached;
      for (const other of [await launch(s), await pickHere(s)]) {
        expect(other.status).toBe(409);
        expect(await errorOf(other)).toContain("A session is already starting");
      }
      during.open();
    }

    const res = await first;
    expect(res.status).toBe(201);
    expect((await res.json()) as StartSessionResult).toMatchObject({ detached: { machine: machine.name } });
    expect(s.startedThere()).toHaveLength(1);
    expect(s.spawned).toEqual([]);
    expect(board.services.holds.get(backlog.id)).toMatchObject({ machineId: machine.id });
    const link = board.services.tasks.detail(backlog.id).links.find((l) => l.kind === "agent_session");
    expect(link?.kind === "agent_session" && link.ref.machine?.name).toBe("engine");
    // Still in Backlog: planning it moves it on, there.
    expect(board.services.tasks.summary(backlog.id)).toMatchObject({ status: "backlog", runOn: machine.id });
  });

  it("is taken back when the session doesn't start there, and can be started again", async () => {
    const s = await setup();
    const { board, backlog, machine, net } = s;
    net.rewrite = (path, res) =>
      path.endsWith("/sessions")
        ? Response.json({ error: { code: "CONFLICT", message: "tmux said no" } }, { status: 409 })
        : res;
    const failed = await launch(s);
    expect(failed.status).toBe(409);
    expect(await errorOf(failed)).toMatch(/tmux said no.*was taken back from engine/);
    expect(board.services.holds.get(backlog.id)).toBeNull();
    expect(s.spawned).toEqual([]);

    net.rewrite = null;
    expect((await launch(s)).status).toBe(201);
    expect(board.services.holds.get(backlog.id)).toMatchObject({ machineId: machine.id });
  });
});

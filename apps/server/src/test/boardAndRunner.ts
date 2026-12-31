import { mkdirSync } from "node:fs";
import { CopiedProject } from "@repo/contracts";
import type { IntegrationOverrides } from "../integrations/deps.ts";
import type { SessionDirs } from "../integrations/agents/agentSessions.ts";
import type { GitResult } from "../integrations/backup/backup.ts";
import { createTestHarness } from "./harness.ts";
import { machineLine, type MachineLine } from "./machineSocket.ts";

export interface PairOptions {
  /** `origin` of each project folder on the board, by its path; a folder not listed has none. */
  remotes?: Record<string, string>;
  /** What the runner's `git clone` does; succeeds without touching the disk unless set. */
  clone?: (url: string, dir: string) => Promise<GitResult>;
  board?: IntegrationOverrides;
  runner?: IntegrationOverrides;
  /** Where the runner's harnesses keep their files, for tests that read a session there. */
  runnerSessionDirs?: SessionDirs;
  /** The runner's user's home, where its harnesses' skill folders are: a temp folder for tests of skill sync. */
  runnerUserHome?: string;
  /** Where the runner looks for T3 Code's runtime file: a temp folder with one makes T3 Code run there. */
  runnerT3Home?: string;
  /**
   * Before a hand-over, the user sets the project up on the runner as the folder `clone` makes (ADR 0019), as tests
   * from before then expect. False leaves every project not set up, for tests of that.
   */
  autoSetUp?: boolean;
  /** `cortex` makes the board a cloud server, and the runner one of Cortex's, which keeps no copies (ADR 0042). */
  boardRole?: "cortex";
  /** Where the runner makes its worktrees, for tests that check what it removes. */
  runnerWorktreesDir?: string;
  /** The board's database file, for a test that opens it again; close `board.db` before its folder goes. */
  boardDbPath?: string;
}

/** The project of a task a request carries (a session, a thread, a run's job), if it carries one. */
function carriedProject(body: string): CopiedProject | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  const sent = parsed as {
    carried?: { project?: unknown };
    taskId?: unknown;
    project?: unknown;
  } | null;
  const project = sent?.carried?.project ?? (typeof sent?.taskId === "string" ? sent.project : undefined);
  const read = CopiedProject.safeParse(project);
  return read.success ? read.data : null;
}

/** Whether a machine can be reached, as the test sets it: down ends its connection, up opens a new one. */
export interface MachineNet {
  up: boolean;
  /** Runs before an answer of the machine's reaches the board. */
  answering: ((path: string) => Promise<void>) | null;
  /** Runs before a request of the board's reaches the machine: one held here comes late. */
  arriving: ((path: string) => Promise<void>) | null;
}

/**
 * A board and a runner, each the real app on its own in-memory database, the runner connected to the board as a machine
 * connects (ADR 0027), over an in-memory socket (test/machineSocket.ts). `net.up = false` ends the connection as a
 * machine that can't be reached; `true` connects it again. Nothing polls: a test drives each round with `sync()`.
 */
/** The first wait before the board asks a machine again (2s on a real board). */
const RETRY_MS = 50;

export async function createBoardAndRunner(options: PairOptions = {}) {
  const clock = { now: new Date("2026-01-05T10:00:00.000Z") };
  /** Connections being opened again, which the next round waits for. */
  const reconnecting = new Set<Promise<void>>();
  const settle = async () => {
    while (reconnecting.size > 0) await Promise.allSettled(reconnecting);
  };
  const reconnect = (line: MachineLine) => {
    const opening = line.connect().catch(() => {});
    reconnecting.add(opening);
    void opening.finally(() => reconnecting.delete(opening));
  };
  /** A machine's reachability, which connects or drops `line` as it is set. */
  const netOf = (line: () => MachineLine): MachineNet => {
    let up = true;
    return {
      get up() {
        return up;
      },
      set up(next: boolean) {
        if (next === up) return;
        up = next;
        if (next) reconnect(line());
        else line().drop();
      },
      answering: null,
      arriving: null,
    };
  };

  let line: MachineLine;
  const link = netOf(() => line);
  const net = Object.assign(link, {
    /** How many of the runner's next answers are lost on the way back, after the runner has acted on the request. */
    loseAnswers: 0,
    sent: [] as Array<{ path: string; method: string }>,
    /** Changes the runner's answers on the way back: an older runner's descriptor, say. */
    rewrite: null as ((path: string, res: Response) => Response | Promise<Response>) | null,
  });
  const cloned: Array<{ url: string; dir: string }> = [];
  /** What the user would do on the machine first: choose the project's folder, here the one `clone` fills. */
  const setUpFor = async (project: CopiedProject) => {
    if (!project.remote || runner.services.workingCopies.checkoutOf(project)) return;
    const dir = await runner.integrations.runnerHost.checkouts.ensure(project);
    if (!dir) return;
    mkdirSync(dir, { recursive: true });
    await runner.services.workingCopies.setCheckout(project, dir);
  };
  // Set by `forget`: the runner no longer works for the board, as after it was told it was removed or `connect stop`.
  let forgotten = false;
  const runner = createTestHarness({
    role: "runner",
    cortex: () => (forgotten ? null : line.cortex()),
    ...(options.runnerSessionDirs ? { sessionDirs: options.runnerSessionDirs } : {}),
    ...(options.runnerT3Home ? { t3Home: options.runnerT3Home } : {}),
    ...(options.runnerUserHome ? { userHome: options.runnerUserHome } : {}),
    ...(options.runnerWorktreesDir ? { worktreesDir: options.runnerWorktreesDir } : {}),
    integrations: {
      now: () => clock.now,
      readRemote: () => null,
      ...options.runner,
      // Merged: a test that sets something else of it still clones nothing for real.
      runnerHost: {
        clone:
          options.clone ??
          ((url, dir) => {
            cloned.push({ url, dir });
            return Promise.resolve({ code: 0, stdout: "", stderr: "" });
          }),
        ...options.runner?.runnerHost,
      },
    },
  });
  runner.services.settings.update({ machineName: "engine" });

  const remotes = options.remotes ?? {};
  const board = createTestHarness({
    ...(options.boardRole ? { role: options.boardRole } : {}),
    ...(options.boardDbPath ? { dbPath: options.boardDbPath } : {}),
    integrations: {
      now: () => clock.now,
      runGit: (args, cwd) =>
        Promise.resolve(
          args[0] === "remote" && remotes[cwd]
            ? { code: 0, stdout: `${remotes[cwd]}\n`, stderr: "" }
            : { code: 1, stdout: "", stderr: "no remote" },
        ),
      log: { warn: () => {} },
      ...options.board,
      // A machine that didn't answer is asked again soon: a test that drops one waits for the next try, not 2s.
      fleet: { retryMs: RETRY_MS, ...options.board?.fleet },
    },
  });

  /** Connects a machine to the board with a credential of its own, and looks at it once. */
  const join = async (app: typeof runner, name: string, made: MachineLine) => {
    await made.connect();
    const record = board.services.fleet.byInstance(app.instanceId);
    if (!record) throw new Error(`${name} didn't join the board`);
    return board.integrations.fleet.check(record.id);
  };
  /** A credential made for `app`'s install, as a join code makes one (ADR 0031). */
  const newLine = (app: typeof runner, name: string, hooks: Parameters<typeof machineLine>[3]) =>
    machineLine(
      board,
      app,
      board.services.devices.add({ kind: "runner", name, instanceId: app.instanceId }).device,
      hooks,
    );

  line = newLine(runner, "engine", {
    async before(path, method, body) {
      net.sent.push({ path, method });
      await link.arriving?.(path);
      if (options.autoSetUp === false || body.length === 0) return;
      // Work on a task carries it, with no hand-over before (ADR 0042): the project is set up as it arrives.
      const carried = carriedProject(new TextDecoder().decode(body));
      if (carried) await setUpFor(carried);
    },
    async after(path, res) {
      await link.answering?.(path);
      // The link went down while the runner was answering: the answer is lost.
      if (!link.up) return null;
      if (net.loseAnswers > 0 && path !== "/machine/descriptor") {
        net.loseAnswers -= 1;
        // The connection drops with it, and the machine connects again, as it does.
        reconnectSoon(line);
        return null;
      }
      return net.rewrite ? net.rewrite(path, res) : res;
    },
  });
  const reconnectSoon = (which: MachineLine) => queueMicrotask(() => link.up && reconnect(which));
  const machine = await join(runner, "engine", line);

  /** One round of the board with the runner: edits out, log in, questions answered. */
  const sync = async () => {
    await settle();
    return board.integrations.fleetSync.pump(machine.id);
  };
  /** Takes the link down or brings it back, telling the board's link to look again. */
  const setLink = async (up: boolean) => {
    link.up = up;
    await settle();
    clock.now = new Date(clock.now.getTime() + 60_000);
    await board.integrations.fleet.check(machine.id).catch(() => {});
  };
  /** The machines added beside the first one (`addRunner`). */
  const others: Array<{ app: typeof runner; line: MachineLine }> = [];
  /** Connects one more machine, with a connection of its own. Its projects' folders are the test's to set up. */
  const addRunner = async (
    name: string,
    own: { worktreesDir?: string; userHome?: string; integrations?: IntegrationOverrides } = {},
  ) => {
    let made: MachineLine;
    const reach = netOf(() => made);
    const app = createTestHarness({
      role: "runner",
      cortex: () => made.cortex(),
      ...(own.worktreesDir ? { worktreesDir: own.worktreesDir } : {}),
      ...(own.userHome ? { userHome: own.userHome } : {}),
      integrations: { now: () => clock.now, readRemote: () => null, ...own.integrations },
    });
    app.services.settings.update({ machineName: name });
    made = newLine(app, name, {
      async after(path, res) {
        await reach.answering?.(path);
        return reach.up ? res : null;
      },
    });
    others.push({ app, line: made });
    return { app, machine: await join(app, name, made), net: reach };
  };
  /**
   * Wipes the first machine, joins a new install and puts it in the old one's place by the board's own Replace (ADR
   * 0031). The machine keeps its id, which from then on reaches the new install.
   */
  const replaceMachine = async (own: Parameters<typeof addRunner>[1] = {}) => {
    const fresh = await addRunner("engine 2", own);
    await setLink(false);
    board.services.disconnects.disconnected(machine.id);
    const { id, instanceId } = fresh.machine;
    board.integrations.fleet.replace(machine.id, { id, instanceId }, "user");
    await board.integrations.fleet.check(machine.id);
    return fresh;
  };
  const stop = () => {
    line.drop();
    for (const other of others) other.line.drop();
    board.integrations.fleet.stop();
    board.integrations.fleetSync.stop();
  };
  /** The runner forgets the board: it has no Cortex from then on. */
  const forget = () => {
    forgotten = true;
  };
  return {
    board,
    runner,
    machine,
    net,
    clock,
    cloned,
    sync,
    link: setLink,
    forget,
    stop,
    setUpFor,
    addRunner,
    replaceMachine,
  };
}

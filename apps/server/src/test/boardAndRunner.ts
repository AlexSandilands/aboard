import { mkdirSync } from "node:fs";
import { CopiedProject, HandOverRequest, FLEET_TASKS_PATH } from "@repo/contracts";
import type { IntegrationOverrides } from "../integrations/index.ts";
import type { SessionDirs } from "../integrations/agentSessions.ts";
import type { GitResult } from "../integrations/backup.ts";
import { createFleetClient } from "../integrations/fleetClient.ts";
import { createMemoryFleetSecrets } from "../integrations/fleetSecrets.ts";
import { createTestHarness } from "./harness.ts";

/** The address the board reaches the runner at: a tailnet one, which plain http may go to. */
const RUNNER_URL = "http://100.101.102.103:4318";

export interface PairOptions {
  /** `origin` of each project folder on the board, by its path; a folder not listed has none. */
  remotes?: Record<string, string>;
  /** What the runner's `git clone` does; succeeds without touching the disk unless set. */
  clone?: (url: string, dir: string) => Promise<GitResult>;
  board?: IntegrationOverrides;
  runner?: IntegrationOverrides;
  /** Where the runner's harnesses keep their files, for tests that read a session there. */
  runnerSessionDirs?: SessionDirs;
  /** Where the runner looks for T3 Code's runtime file: a temp folder with one makes T3 Code run there. */
  runnerT3Home?: string;
  /**
   * Before a hand-over, the user sets the project up on the runner as the folder `clone` makes (ADR 0019), as tests
   * from before then expect. False leaves every project not set up, for tests of that.
   */
  autoSetUp?: boolean;
  /**
   * `cortex` makes the board a cloud server. A machine opens the connection to a real one; here it is reached as on a
   * board at home, which is the same to everything above the connection.
   */
  boardRole?: "cortex";
  /** The runner is a board's own (of this board's instance id), which clones projects by itself. */
  runnerHostedBy?: string;
  /** Where the runner makes its worktrees, for tests that check what it removes. */
  runnerWorktreesDir?: string;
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

/** The link to a machine added beside the first: `answering` runs before an answer of its reaches the board. */
interface OtherLink {
  up: boolean;
  answering: ((path: string) => Promise<void>) | null;
}

/**
 * A board and a runner, each the real app on its own in-memory database, paired and connected. The board's
 * requests to the runner are handed straight to the runner's app; `net.up = false` makes them fail as a machine
 * that can't be reached does. Nothing polls: a test drives each round with `sync()`.
 */
export async function createBoardAndRunner(options: PairOptions = {}) {
  const clock = { now: new Date("2026-01-05T10:00:00.000Z") };
  const net = {
    up: true,
    /** How many of the runner's next answers are lost on the way back, after the runner has acted on the request. */
    loseAnswers: 0,
    sent: [] as Array<{ path: string; method: string }>,
    /** Changes the runner's answers on the way back: an older runner's descriptor, say. */
    rewrite: null as ((path: string, res: Response) => Response | Promise<Response>) | null,
  };
  const cloned: Array<{ url: string; dir: string }> = [];
  /** What the user would do on the machine first: choose the project's folder, here the one `clone` fills. */
  const setUpFor = async (project: CopiedProject) => {
    if (!project.remote || runner.services.workingCopies.checkoutOf(project)) return;
    const dir = await runner.integrations.runnerHost.checkouts.ensure(project);
    if (!dir) return;
    mkdirSync(dir, { recursive: true });
    runner.services.workingCopies.setCheckout(project, dir);
    // As the set-up route does: a project new on the runner gets the board's Sail switches.
    runner.services.runnerSail.reapply();
  };
  const runner = createTestHarness({
    role: "runner",
    ...(options.runnerHostedBy ? { hostedBy: options.runnerHostedBy } : {}),
    ...(options.runnerSessionDirs ? { sessionDirs: options.runnerSessionDirs } : {}),
    ...(options.runnerT3Home ? { t3Home: options.runnerT3Home } : {}),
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

  /** The machines added beside the first one (`addRunner`), by host. */
  const others = new Map<string, { app: ReturnType<typeof createTestHarness>; net: OtherLink }>();

  const fetchFn = (async (input: string, init?: RequestInit) => {
    const other = others.get(new URL(input).host);
    if (other) {
      const { signal: _signal, ...rest } = init ?? {};
      const { pathname, search, host } = new URL(input);
      if (!other.net.up) throw new TypeError("fetch failed");
      const res = await other.app.request(`${pathname}${search}`, {
        ...rest,
        headers: { ...Object.fromEntries(new Headers(init?.headers)), host },
      });
      await other.net.answering?.(pathname);
      if (!other.net.up) throw new TypeError("fetch failed");
      return res;
    }
    if (!net.up) throw new TypeError("fetch failed");
    const url = new URL(input);
    net.sent.push({ path: url.pathname, method: init?.method ?? "GET" });
    const { signal: _signal, ...rest } = init ?? {};
    if (options.autoSetUp !== false && url.pathname === FLEET_TASKS_PATH && init?.method === "POST") {
      // The board's own requests carry their body as a string.
      await setUpFor(HandOverRequest.parse(JSON.parse(init.body as string)).project);
    } else if (options.autoSetUp !== false && !options.runnerHostedBy && typeof init?.body === "string") {
      // Cortex's work on a task carries it, with no hand-over before (ADR 0042): the project is set up as it arrives.
      // A board's own runner clones it by itself.
      const carried = carriedProject(init.body);
      if (carried) await setUpFor(carried);
    }
    const res = await runner.request(`${url.pathname}${url.search}`, {
      ...rest,
      headers: { ...Object.fromEntries(new Headers(init?.headers)), host: url.host },
    });
    // The link went down while the runner was answering: the answer is lost.
    if (!net.up) throw new TypeError("fetch failed");
    if (net.loseAnswers > 0 && url.pathname !== "/machine/descriptor") {
      net.loseAnswers -= 1;
      throw new TypeError("fetch failed");
    }
    return net.rewrite ? net.rewrite(url.pathname, res) : res;
  }) as typeof fetch;

  const remotes = options.remotes ?? {};
  const secrets = createMemoryFleetSecrets();
  const board = createTestHarness({
    ...(options.boardRole ? { role: options.boardRole } : {}),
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
      fleet: { ...options.board?.fleet, fetch: fetchFn, secrets },
    },
  });
  const client = createFleetClient({
    secrets,
    board: () => ({ instanceId: board.instanceId, name: "board" }),
    fetch: fetchFn,
  });
  /** Pairs a machine with the board and looks at it once. */
  const pair = async (app: typeof runner, url: string) => {
    const descriptor = await client.pair(url, app.services.fleetAuth.createPairingCode().code, app.instanceId);
    const { id } = board.services.fleet.add({
      instanceId: descriptor.instanceId,
      name: descriptor.name,
      routes: [{ kind: "direct", url }],
    });
    // Starts its link.
    const added = board.integrations.fleet.update(id, {});
    await board.integrations.fleet.check(id);
    return added;
  };
  const machine = await pair(runner, RUNNER_URL);

  /** One round of the board with the runner: edits out, log in, questions answered. */
  const sync = () => board.integrations.fleetSync.pump(machine.id);
  /** Takes the link down or brings it back, telling the board's link to look again. */
  const link = async (up: boolean) => {
    net.up = up;
    // Past the client's memory of who answered, so the next request asks again.
    clock.now = new Date(clock.now.getTime() + 60_000);
    await board.integrations.fleet.check(machine.id).catch(() => {});
  };
  /** Connects one more machine, with a link of its own. Its projects' folders are the test's to set up. */
  const addRunner = async (name: string, own: { worktreesDir?: string; integrations?: IntegrationOverrides } = {}) => {
    const app = createTestHarness({
      role: "runner",
      ...(own.worktreesDir ? { worktreesDir: own.worktreesDir } : {}),
      integrations: { now: () => clock.now, readRemote: () => null, ...own.integrations },
    });
    app.services.settings.update({ machineName: name });
    const host = `100.101.102.${110 + others.size}:4318`;
    const reach: OtherLink = { up: true, answering: null };
    others.set(host, { app, net: reach });
    return { app, machine: await pair(app, `http://${host}`), net: reach };
  };
  const stop = () => {
    for (const { app } of others.values()) app.integrations.runnerHost.bridge.wake();
    board.integrations.fleet.stop();
    board.integrations.fleetSync.stop();
    // The fake fetch can't abort the runner's side of a held read of the log, which would wait out its 8 seconds while
    // the next test files run in this worker (as a tracked job: loopMonitor.test.ts).
    runner.integrations.runnerHost.bridge.wake();
  };
  return { board, runner, machine, net, clock, cloned, sync, link, stop, setUpFor, addRunner };
}

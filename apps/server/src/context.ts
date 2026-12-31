import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { EventBus } from "./bus.ts";
import type { BoardScope } from "./boards/types.ts";
import { boardUrlOf, configWith, isOwnComputer, type Config } from "./config.ts";
import { openDatabase, type Db } from "./db/database.ts";
import { createRepos } from "./db/repos/index.ts";
import { instanceIdOf } from "./instance.ts";
import type { RunnerScope } from "./fleet/runner/types.ts";
import { othersOnMachine } from "./fleet/runner/share.ts";
import { withoutComputer } from "./integrations/cortex.ts";
import { createIntegrations } from "./integrations/index.ts";
import type { IntegrationOverrides } from "./integrations/deps.ts";
import { createMachineReads, usageDirsOf } from "./integrations/machineReads.ts";
import { remoteIdentity } from "./fleet/shared/repositoryOf.ts";
import { machineWorkWait, taskWorkMachine, workMachine } from "./fleet/cortex/workWait.ts";
import { createServices } from "./services/index.ts";
import { applyTimeZone, storedTimeZone } from "./services/timeZone.ts";
import type { Services } from "./services/types.ts";
import { sessionMark } from "./signInConfig.ts";
import type { AppContext } from "./app.ts";

/** The repository a folder's `origin` names, read on the spot (a runner logs it with a task made in that folder). */
function readRemote(workspaceRoot: string): { remote: string; remoteUrl: string } | null {
  const result = spawnSync("git", ["remote", "get-url", "origin"], {
    cwd: workspaceRoot,
    encoding: "utf8",
    timeout: 5_000,
  });
  const remoteUrl = result.status === 0 ? result.stdout.trim() : "";
  const remote = remoteUrl ? remoteIdentity(remoteUrl) : null;
  return remote ? { remote, remoteUrl } : null;
}

/** In a cloud board's settings: whose folder in the backup repository is its own. */
export const INSTANCE_ID_KEY = "instanceId";

/**
 * A cloud server's id, kept in its database: brought back from the bucket on an empty volume it is the same board, whose
 * folder in the backup repository is its own. The file in the data dir isn't in the bucket.
 */
function instanceIdIn(db: Db, make: () => string): string {
  const { settings } = createRepos(db);
  const known = settings.get(INSTANCE_ID_KEY);
  if (typeof known === "string") return known;
  const id = make();
  settings.set(INSTANCE_ID_KEY, id);
  return id;
}

type ContextConfig = Pick<
  Config,
  "dbPath" | "port" | "webPort" | "token" | "t3Home" | "pollers" | "userHome" | "sessionDirs" | "role"
> &
  Partial<
    Pick<
      Config,
      | "webDist"
      | "homeDir"
      | "worktreesDir"
      | "attachmentsDir"
      | "harnessHomes"
      | "demo"
      | "modelPricesPath"
      | "bind"
      | "releaseUrl"
      | "insideCortex"
      | "signIn"
      | "localRunner"
      | "proxy"
      | "bucket"
    >
  > & {
    /** This board's id (instance.ts); read from the data dir unless set. An in-memory database gets a new one. */
    instanceId?: string;
  };

/** Wires db → bus → integrations → services. Used by main.ts and tests. */
export function createContext(
  config: ContextConfig,
  given: IntegrationOverrides = {},
  /** The board's view of the server it shares with others (boards/host.ts); none for a runner, or a test of one board. */
  server?: BoardScope,
  /** A store's view of the runner it is in (fleet/runner/stores.ts); none for a board. */
  runner?: RunnerScope,
): AppContext & { db: Db } {
  const db = openDatabase(config.dbPath);
  try {
    return wire(
      db,
      config,
      config.role === "cortex" ? withoutComputer(given, { gh: isOwnComputer(config) }) : given,
      server,
      runner,
    );
  } catch (error) {
    db.close();
    throw error;
  }
}

function wire(
  db: Db,
  config: ContextConfig,
  overrides: IntegrationOverrides,
  server?: BoardScope,
  runner?: RunnerScope,
): AppContext & { db: Db } {
  // Before anything reads the local time of a date. A server with a list of boards did it before it opened any.
  if (config.role === "cortex" && !server) {
    const zone = storedTimeZone(createRepos(db));
    if (zone) applyTimeZone(zone);
  }
  // Next to the database unless set; an in-memory one (tests) has no folder, so a temp one stands in.
  const attachmentsDir =
    config.attachmentsDir ??
    (config.dbPath === ":memory:" ? join(tmpdir(), "attachments-test") : join(dirname(config.dbPath), "attachments"));
  // An in-memory board keeps the fetched price list in memory only.
  const modelPricesPath =
    config.modelPricesPath ?? (config.dbPath === ":memory:" ? null : join(dirname(config.dbPath), "model-prices.json"));
  const ownId = () =>
    config.instanceId ?? (config.dbPath === ":memory:" ? randomUUID() : instanceIdOf(dirname(config.dbPath)));
  const instanceId = config.role === "cortex" ? instanceIdIn(db, ownId) : ownId();
  const bus = new EventBus();
  let services: Services | null = null;
  const reads = runner?.reads ?? createMachineReads(config, overrides);
  const integrations = createIntegrations(
    {
      // Next to the database unless set, so a test's worktrees land in its own temp folder.
      config: configWith(config, {
        // What this board starts calls this board, and the links it gives open it.
        ...(server ? { basePath: server.basePath, pagePath: server.pagePath, boardRef: server.ref } : {}),
        worktreesDir: config.worktreesDir ?? join(dirname(config.dbPath), "worktrees"),
        attachmentsDir,
        instanceId,
        modelPricesPath,
        // An in-memory board keeps its machine tokens in memory too.
        reposDir:
          config.dbPath === ":memory:"
            ? join(tmpdir(), "repos-test", instanceId)
            : join(dirname(config.dbPath), "repos"),
      }),
      bus,
      services: () => {
        if (!services) throw new Error("services not ready");
        return services;
      },
      ...(server ? { server } : {}),
      ...(runner ? { runner } : {}),
      reads,
    },
    overrides,
  );
  services = createServices({
    db,
    bus,
    ...(runner ? { othersOnMachine: (at: Date) => othersOnMachine(runner, at) } : {}),
    t3Status: () => integrations.t3Status(),
    boardUrl: () => boardUrlOf(config),
    attachmentsDir,
    instanceId,
    cookieSecret: config.signIn?.cookieSecret ?? null,
    sessionMark: config.signIn ? sessionMark(config.signIn) : null,
    userHome: config.userHome,
    // Its data dir (beside the database), the process's whole data dir (a runner's other boards' stores and its own
    // files) and worktrees; an in-memory board (tests) has no data dir.
    ownFolders: [
      config.dbPath === ":memory:" ? "" : dirname(config.dbPath),
      config.dbPath === ":memory:" ? "" : (config.homeDir ?? ""),
      attachmentsDir,
      config.worktreesDir ?? "",
    ].filter(Boolean),
    ...(overrides.runnerHost?.folderGate ? { folderGate: overrides.runnerHost.folderGate } : {}),
    ...(overrides.runnerHost?.folderLooks ? { folderLooks: overrides.runnerHost.folderLooks } : {}),
    ...(config.harnessHomes ? { harnessHomes: config.harnessHomes } : {}),
    usageDirs: usageDirsOf(config),
    usageLocator: reads.usageLocator,
    skillFolders: reads.skills,
    prHostHoldsTasks: (host) => integrations.prHostHoldsTasks(host),
    fetchThreadUsage: (threadId) => integrations.t3ThreadUsage(threadId),
    modelPrices: () => integrations.modelPrices.current(),
    role: config.role,
    machineCheckout: (machineId, projectId) => integrations.machineProjects.state(machineId, projectId),
    heldWork: {
      shell: (request) => integrations.remoteWork.shell(request),
      script: (request) => integrations.remoteWork.script(request),
      folder: (machineId, projectId) =>
        integrations.fleet.checkouts(machineId)?.find((c) => c.projectId === projectId)?.path ?? null,
      wait: (machineId, projectId, needsAgent) =>
        machineWorkWait(services!, integrations.fleet, machineId, projectId, needsAgent),
      runsOn: ({ automation, projectId, taskId }, needsAgent) =>
        taskId
          ? taskWorkMachine(services!, integrations.fleet, taskId, needsAgent, overrides.now?.(), automation)
          : workMachine(services!, integrations.fleet, { automation, projectId }, needsAgent, overrides.now?.()),
    },
    stoppable: {
      shell: (run) => integrations.runnerHost.stopper.command("command", run),
      script: (run) => integrations.runnerHost.stopper.command("script", run),
    },
    readRemote: overrides.readRemote ?? readRemote,
    ...(server ? { shared: server } : {}),
    ownRunner: overrides.cortexOwnRunner ?? server?.ownRunner ?? (() => null),
    ownRunnerDevice: overrides.cortexOwnRunnerDevice ?? server?.ownRunnerDevice ?? (() => null),
    localSignIn: config.signIn?.provider.kind === "local",
    ...(overrides.now ? { now: overrides.now } : {}),
    ...(overrides.mono ? { mono: overrides.mono } : overrides.now ? { mono: () => overrides.now!().getTime() } : {}),
    ...(overrides.automations ? { automations: overrides.automations } : {}),
    ...(overrides.runShell ? { runShell: overrides.runShell } : {}),
    ...(overrides.runScript ? { runScript: overrides.runScript } : {}),
    ...(overrides.runGit ? { runGit: overrides.runGit } : {}),
  });
  const { signInProvider } = overrides;
  return {
    db,
    bus,
    services,
    integrations,
    config: server
      ? configWith(config, { basePath: server.basePath, pagePath: server.pagePath, boardRef: server.ref })
      : config,
    instanceId,
    ...(server ? { server } : {}),
    ...(runner ? { runner } : {}),
    ...(signInProvider ? { signInProvider } : {}),
  };
}

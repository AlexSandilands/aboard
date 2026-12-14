import { SERVER_LAUNCHER_NAME, isT3ThreadId, type TaskLink } from "@repo/contracts";
import { AppError, needsRunner } from "../errors.ts";
import { defaultRunGit } from "./backup.ts";
import { headlessDriverFor } from "./headlessDrivers.ts";
import type { IntegrationOverrides } from "./index.ts";
import type { Integrations } from "./types.ts";

// The cortex role: the server in the cloud, where nothing runs on the user's computer (docs/features/cortex.md,
// ADR 0025). Two layers: every integration method says here whether it works there, and the process has no way to start
// an agent, a shell or a terminal, so a caller this table misses finds nothing to run.

/** It works in the cloud as it is: the board's own data, a git host's API, or a machine reached over the network. */
const HERE = "here";
/** Part of it works; `inTheCloud` says which. */
const PARTLY = "partly";

/**
 * Where each method stands. A method that needs a computer has what it does, starting the error's sentence, under
 * `rejects` when it answers with a promise and `throws` when it doesn't.
 */
type Stands = {
  [K in keyof Integrations]:
    | typeof HERE
    | typeof PARTLY
    | (Integrations[K] extends (...args: never[]) => infer Answer
        ? Answer extends Promise<unknown>
          ? { rejects: string }
          : { throws: string }
        : never);
};

const T3 = "T3 Code";
const SESSION = "Starting an agent session";
const THREAD = "Starting a T3 Code thread";
const REOPEN = "Reopening an agent session";

/** Every method of `Integrations`: a new one doesn't compile until it says where it stands. */
export const CLOUD_STANDS = {
  t3Status: HERE,
  asLocalBoard: HERE,
  gitHostStatuses: HERE,
  prHostHoldsTasks: HERE,
  prAgentHints: HERE,
  runTools: HERE,
  fleet: PARTLY,
  runnerHost: HERE,
  fleetSync: HERE,
  heldFreshness: HERE,
  sailSync: HERE,
  remoteWork: HERE,
  machineProjects: HERE,
  projectChecks: PARTLY,
  machineFixes: HERE,
  reattach: HERE,
  readSessionTranscript: { rejects: "Reading a session's transcript" },
  start: HERE,
  stop: HERE,
  // A GitHub issue or milestone is read through GitHub's API. A ticket needs an agent; the imports service refuses it.
  startImport: HERE,
  resumeImports: HERE,
  listT3Projects: { rejects: T3 },
  importT3Projects: { rejects: T3 },
  refreshLink: PARTLY,
  prLinked: HERE,
  taskViewed: HERE,
  mergePr: HERE,
  mergeTaskPr: HERE,
  setEpicDelivery: PARTLY,
  t3LaunchOptions: { rejects: THREAD },
  moveCheck: { rejects: "Moving a task for an agent session" },
  chooseRunOn: HERE,
  t3ProjectLaunchOptions: { rejects: THREAD },
  t3ModelCatalog: { rejects: T3 },
  resolveLinkInput: PARTLY,
  startT3Thread: { rejects: THREAD },
  startT3ProjectThread: { rejects: THREAD },
  startT3PlanningThread: { rejects: THREAD },
  launchT3TaskThread: { rejects: THREAD },
  messageT3Thread: { rejects: "Messaging a T3 Code thread" },
  testT3: { rejects: T3 },
  connectT3: { rejects: T3 },
  resumeCommand: { throws: REOPEN },
  resumeSession: { rejects: REOPEN },
  terminalInfo: { throws: "Opening a terminal" },
  providers: { rejects: "Checking for agent apps" },
  repairT3AntigravityLink: { throws: T3 },
  agentModels: { rejects: "Listing an agent app's models" },
  providerLimits: { rejects: "Reading plan limits" },
  demoProviderLimits: HERE,
  userMcpServers: { rejects: "Reading an agent app's MCP servers" },
  sessionLaunchOptions: { rejects: SESSION },
  startCustomHandoff: { rejects: "Starting a hand-off" },
  startSession: { rejects: SESSION },
  startPlanningSession: { rejects: SESSION },
  modelPrices: HERE,
  t3ThreadUsage: PARTLY,
  sessionTranscript: { rejects: "Reading a session's transcript" },
  askSettings: { rejects: "Asking about settings" },
  sailPass: HERE,
  generateDigest: HERE,
  digestsIdle: HERE,
  backupStatus: HERE,
  runBackup: HERE,
  backupMachines: HERE,
  backupHistory: HERE,
  backupDiff: HERE,
  restoreBackupTasks: HERE,
  restoreBackupBoard: HERE,
  backupMachineTasks: HERE,
  importBackupTasks: HERE,
  backupSetupInfo: HERE,
  createBackupRepo: HERE,
  checkBackupRemote: HERE,
} as const satisfies Stands;

type PartlyKey = {
  [K in keyof typeof CLOUD_STANDS]: (typeof CLOUD_STANDS)[K] extends typeof PARTLY ? K : never;
}[keyof typeof CLOUD_STANDS];

const rejecting = (feature: string) => () => Promise.reject(needsRunner(feature));
const throwing = (feature: string) => (): never => {
  throw needsRunner(feature);
};

const machinesConnect = () =>
  Promise.reject(
    new AppError(
      "CONFLICT",
      "A board in the cloud can't reach your machines, so they connect to it: add a device of the kind runner for the " +
        `machine, then run \`${SERVER_LAUNCHER_NAME} connect <this board's address>\` there with its credential.`,
    ),
  );

/** `all` as the cortex role has it: what needs a computer answers NEEDS_RUNNER. */
export function inTheCloud(all: Integrations, linkKind: (linkId: string) => TaskLink["kind"]): Integrations {
  const partly: Pick<Integrations, PartlyKey> = {
    // The server can't reach a computer at home, nor log in to one over SSH: a machine opens the connection (ADR 0027).
    fleet: {
      ...all.fleet,
      connect: machinesConnect,
      repair: machinesConnect,
    },
    // Running accepted checks is the machines' work; proposing them has an agent read the project's folder.
    projectChecks: { ...all.projectChecks, generate: throwing("Proposing a checklist") },
    // A PR's state comes from its host. A session's or a thread's is on the computer it runs on.
    async refreshLink(linkId) {
      const kind = linkKind(linkId);
      if (kind === "agent_session") throw needsRunner("Reading an agent session's state");
      if (kind === "t3_thread") throw needsRunner("Reading a T3 Code thread's state");
      await all.refreshLink(linkId);
    },
    async setEpicDelivery(epicId, delivery, actor) {
      if (delivery === "integration") throw needsRunner("Making an epic's integration branch");
      return all.setEpicDelivery(epicId, delivery, actor);
    },
    async resolveLinkInput(input) {
      if (input.agentSession) throw needsRunner("Linking an agent session");
      // A t3code:// link, or a thread id with its environment, says everything. Only T3 Code knows a bare id's.
      const bareThread = input.value && (!input.kind || input.kind === "t3_thread") && isT3ThreadId(input.value.trim());
      if (bareThread) throw needsRunner("Linking a T3 Code thread by its ID alone");
      return { input };
    },
    // Read in the background for every task with a thread: nothing to read is an answer, not an error.
    t3ThreadUsage: () => Promise.resolve(null),
  };
  const refusals = Object.entries(CLOUD_STANDS).flatMap(([name, stands]: [string, Stands[keyof Integrations]]) => {
    if (typeof stands === "string") return [];
    return [[name, "rejects" in stands ? rejecting(stands.rejects) : throwing(stands.throws)]];
  });
  return { ...all, ...partly, ...(Object.fromEntries(refusals) as Partial<Integrations>) };
}

/**
 * The overrides of the cortex role, over a test's: everything that starts an agent, a shell, a terminal or git in a
 * project's folder refuses. Only the backup keeps a git, for its own clone.
 */
export function withoutComputer(overrides: IntegrationOverrides): IntegrationOverrides {
  const agent = rejecting("Running an agent");
  const projectGit = rejecting("Running git in a project's folder");
  return {
    ...overrides,
    headlessExecutor: { driverFor: headlessDriverFor, run: agent, realProcess: false },
    runAgent: agent,
    runHeadless: agent,
    runImport: agent,
    sailRunner: { start: agent },
    runGit: projectGit,
    sailGit: projectGit,
    // Its clone of the backup repository is the server's own, in the data dir.
    backupGit: overrides.runGit ?? defaultRunGit,
    runShell: rejecting("Running a shell command"),
    runScript: rejecting("Running a script"),
    spawnTerminal: rejecting("Opening a terminal"),
    readRemote: () => null,
    listMcpServers: () => Promise.resolve([]),
    listUserMcpServers: () => Promise.resolve(null),
  };
}

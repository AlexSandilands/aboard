import {
  AGENT_HARNESSES,
  canFork,
  isT3ThreadId,
  resumeArgv,
  tmuxAttachCommand,
  type CustomHandoff,
  type ResumeResult,
  type TaskLink,
} from "@repo/contracts";
import { AppError, needsRunner } from "../errors.ts";
import { defaultRunGit } from "./backup/backup.ts";
import { headlessDriverFor } from "./agents/headlessDrivers.ts";
import type { IntegrationOverrides } from "./deps.ts";
import { noMachineRecorded } from "./agents/sessionTranscript.ts";
import { copyCommand } from "./terminal.ts";
import { machineT3Catalog } from "../fleet/cortex/remoteT3.ts";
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
  gitHostStatuses: HERE,
  githubApp: HERE,
  checkGh: HERE,
  reachesRepository: HERE,
  prHostHoldsTasks: HERE,
  prAgentHints: HERE,
  runTools: HERE,
  fleet: HERE,
  runnerHost: HERE,
  fleetSync: HERE,
  // On the machine holding the task. Nothing works on one the server holds.
  stopTask: HERE,
  heldFreshness: HERE,
  sailSync: HERE,
  remoteWork: HERE,
  machineProviders: HERE,
  machineProjects: HERE,
  folderProjects: HERE,
  // Run and proposed on the machines with the project's checkout.
  projectChecks: HERE,
  // Sent to the connected machines (skillSyncs.ts).
  skillSyncs: HERE,
  // Added and taken out by the connected machines (fleet/cortex/boardAccess.ts).
  boardAccess: HERE,
  machineFixes: HERE,
  activity: HERE,
  reattach: HERE,
  // On the connected machine the session ran on, while its owner shares its session history (remoteWork.transcript).
  readSessionTranscript: PARTLY,
  linkStatus: { rejects: "Reading a session's status" },
  start: HERE,
  stop: HERE,
  // A GitHub issue or milestone is read through GitHub's API; the agent that summarises it, or reads a ticket, runs on
  // one of the user's machines.
  startImport: HERE,
  resumeImports: HERE,
  listT3Projects: { rejects: T3 },
  importT3Projects: { rejects: T3 },
  refreshLink: PARTLY,
  prLinked: HERE,
  taskViewed: HERE,
  mergePr: HERE,
  mergeWarning: HERE,
  mergeTaskPr: HERE,
  // The branch is made on the host rather than with git (index.ts).
  setEpicDelivery: HERE,
  t3LaunchOptions: PARTLY,
  moveCheck: PARTLY,
  machinePickNow: HERE,
  chooseRunOn: HERE,
  // Read from the T3 Code of a connected machine (remoteT3.ts).
  t3ModelCatalog: PARTLY,
  resolveLinkInput: PARTLY,
  startT3Thread: PARTLY,
  launchT3TaskThread: { rejects: THREAD },
  launchTask: PARTLY,
  launchWhere: PARTLY,
  messageT3Thread: PARTLY,
  testT3: { rejects: T3 },
  connectT3: { rejects: T3 },
  resumeCommand: PARTLY,
  resumeSession: PARTLY,
  terminalInfo: { throws: "Opening a terminal" },
  // Asked of the connected machines (machineProviders.ts).
  providers: PARTLY,
  agentModels: PARTLY,
  providerLimits: PARTLY,
  demoProviderLimits: HERE,
  userMcpServers: PARTLY,
  sessionLaunchOptions: PARTLY,
  startCustomHandoff: PARTLY,
  startSession: PARTLY,
  modelPrices: HERE,
  t3ThreadUsage: PARTLY,
  sessionTranscript: PARTLY,
  // Answered by a connected machine (machineProviders.ts).
  askSettings: PARTLY,
  sailPass: HERE,
  sailSettled: HERE,
  sailPlaces: HERE,
  sailPlace: HERE,
  bringImage: HERE,
  backupStatus: HERE,
  runBackup: HERE,
  backupMachines: HERE,
  backupHistory: HERE,
  backupDiff: HERE,
  restoreBackupTasks: HERE,
  restoreBackupBoard: HERE,
  backupMachineTasks: HERE,
  importBackupTasks: HERE,
  cloudBackups: HERE,
  backupDeployKey: HERE,
  checkBackupDeployKey: HERE,
  connectCloudBackup: HERE,
  disconnectCloudBackup: HERE,
} as const satisfies Stands;

type PartlyKey = {
  [K in keyof typeof CLOUD_STANDS]: (typeof CLOUD_STANDS)[K] extends typeof PARTLY ? K : never;
}[keyof typeof CLOUD_STANDS];

const rejecting = (feature: string) => () => Promise.reject(needsRunner(feature));
const throwing = (feature: string) => (): never => {
  throw needsRunner(feature);
};

const CHOOSE_MACHINE = "Choose a connected machine under Run on first, and it starts there.";
const PASTE_IT = "Copy its command and run it on the machine the session ran on.";

/** What `inTheCloud` asks about a task to tell what a connected machine would do from what the server would. */
export interface CloudLookups {
  link: (linkId: string) => TaskLink;
  /**
   * Whether a thread or session started on the task now would run on a connected machine: the one holding it, or the
   * one it is set to run on (`moveTo` as at a launch).
   */
  onMachine: (taskId: string, moveTo?: string | null) => boolean;
  /** Why a task on Any machine has no machine to start on now; null when it isn't on Any machine or one can take it. */
  unpicked: (taskId: string) => string | null;
  /** Whether the thread only asks about finished work, which never moves the task. */
  isFollowUp: (taskId: string, followUp: boolean | undefined) => boolean;
  handoffTarget: (handoffId: string) => CustomHandoff["target"];
  /** Refuses a start on a task its owner hasn't approved, whoever asks (services/approvals.ts assertApproved). */
  assertApproved: (taskId: string) => void;
  /**
   * Refuses a thread or session to anyone but the owner, whose start approves the task as they saw it
   * (services/approvals.ts).
   */
  approveStart: (taskId: string, seen: string | undefined) => void;
  /** Opens a session a connected machine started by itself again, there (fleet/runner/detachedSessions.ts). */
  openOnMachine: (link: Extract<TaskLink, { kind: "agent_session" }>) => Promise<ResumeResult>;
}

/** `all` as the cortex role has it: what needs a computer goes to a connected machine, or answers NEEDS_RUNNER. */
export function inTheCloud(all: Integrations, look: CloudLookups): Integrations {
  /** On Any machine with none able to take it: why, not to choose a machine (fleet.md#any-machine). */
  const noMachine = (taskId: string, what: string) => {
    const why = look.unpicked(taskId);
    return why ? new AppError("CONFLICT", why) : needsRunner(what, CHOOSE_MACHINE);
  };
  const assertThreadOnMachine = (taskId: string, moveTo?: string | null) => {
    if (!look.onMachine(taskId, moveTo)) throw noMachine(taskId, THREAD);
  };
  /** A session starts on the machine with the task, which starts it by itself in tmux there. */
  const assertSessionOnMachine = (taskId: string, moveTo?: string | null) => {
    if (!look.onMachine(taskId, moveTo)) throw noMachine(taskId, SESSION);
  };
  const partly: Pick<Integrations, PartlyKey> = {
    // A PR's state comes from its host. A session's or a thread's is on the computer it runs on.
    async refreshLink(linkId) {
      const { kind } = look.link(linkId);
      if (kind === "agent_session") throw needsRunner("Reading an agent session's state");
      if (kind === "t3_thread") throw needsRunner("Reading a T3 Code thread's state");
      await all.refreshLink(linkId);
    },
    async resolveLinkInput(input, opts) {
      // One a machine passed on says which machine it is on (ADR 0042): that machine reads its state. Only a call the
      // machine passed on may say so; any other caller could name a machine the session never ran on.
      if (input.agentSession && !(opts?.fromMachine && input.agentSession.machine)) {
        throw needsRunner("Linking an agent session");
      }
      // A t3code:// link, or a thread id with its environment, says everything. Only T3 Code knows a bare id's.
      const bareThread = input.value && (!input.kind || input.kind === "t3_thread") && isT3ThreadId(input.value.trim());
      if (bareThread) throw needsRunner("Linking a T3 Code thread by its ID alone");
      return { input };
    },
    // A thread runs in the T3 Code of the machine that has the task, which the connection reaches like any Fleet call.
    async t3LaunchOptions(taskId, handoffId, moveTo) {
      assertThreadOnMachine(taskId, moveTo);
      return all.t3LaunchOptions(taskId, handoffId, moveTo);
    },
    async startT3Thread(taskId, { approving, ...input }, actor) {
      assertThreadOnMachine(taskId, look.isFollowUp(taskId, input.followUp) ? null : input.moveTo);
      look.approveStart(taskId, approving);
      return all.startT3Thread(taskId, input, actor);
    },
    // An agent's start (start_task_thread): on the machine the card's button would start it on. It never approves the
    // task, as the owner's start does: the task must be approved already.
    // On a machine that can take the task now, as epic_overview says (launchOn.startsOn): one with no machine is refused.
    launchWhere(taskId, via) {
      const machine = all.launchWhere(taskId, via);
      if (!machine) throw noMachine(taskId, via === "t3" ? THREAD : SESSION);
      return machine;
    },
    async launchTask(taskId, input, actor) {
      partly.launchWhere(taskId, input.via);
      look.assertApproved(taskId);
      return all.launchTask(taskId, input, actor);
    },
    async startCustomHandoff(taskId, handoffId, { approving, ...input }, actor) {
      if (look.handoffTarget(handoffId) === "t3-code") assertThreadOnMachine(taskId);
      else assertSessionOnMachine(taskId);
      look.approveStart(taskId, approving);
      return all.startCustomHandoff(taskId, handoffId, input, actor);
    },
    // In a machine's T3 Code, which the connection reaches like any Fleet call (message_task_thread).
    async messageT3Thread(link, text) {
      if (!link.ref.machine) throw needsRunner("Messaging a T3 Code thread that is on no connected machine");
      return all.messageT3Thread(link, text);
    },
    // A move goes to another connected machine; the server keeps no code of its own to move from or to.
    async moveCheck(taskId, to, kind) {
      if (!look.onMachine(taskId, to)) throw needsRunner(kind === "session" ? SESSION : THREAD, CHOOSE_MACHINE);
      return all.moveCheck(taskId, to, kind);
    },
    // On the machine with the task, which starts it by itself: the server has no terminal to open it in.
    async sessionLaunchOptions(taskId, handoffId, moveTo) {
      assertSessionOnMachine(taskId, moveTo);
      return all.sessionLaunchOptions(taskId, handoffId, moveTo);
    },
    async startSession(taskId, { approving, ...input }, actor) {
      assertSessionOnMachine(taskId, input.moveTo);
      look.approveStart(taskId, approving);
      return all.startSession(taskId, input, actor);
    },
    // Asked of the machine: left as it is while it runs in tmux there, resumed there once it ended. A fork, or a
    // session started on the machine itself, is pasted there instead (resumeCommand).
    async resumeSession(linkId, input) {
      const link = look.link(linkId);
      if (link.kind !== "agent_session") throw new AppError("VALIDATION", "Not an agent session link");
      if ((input.mode ?? "resume") !== "resume") throw needsRunner(REOPEN, PASTE_IT);
      return look.openOnMachine(link);
    },
    // To paste on the computer the session ran on, which is where its folder and its history are.
    resumeCommand(linkId, mode) {
      const link = look.link(linkId);
      if (link.kind !== "agent_session") throw new AppError("VALIDATION", "Not an agent session link");
      const { ref } = link;
      if (mode === "fork" && !canFork(ref.harness)) {
        throw new AppError("VALIDATION", `${AGENT_HARNESSES[ref.harness].label} sessions can't be forked`);
      }
      // One the machine started by itself runs in tmux there: attaching shows it, running or ended.
      if (mode === "resume" && ref.machine && ref.tmux) return { command: tmuxAttachCommand(ref.tmux), cwd: ref.cwd };
      return { command: copyCommand("sh", resumeArgv(ref, mode), ref.cwd), cwd: ref.cwd };
    },
    // The machines' CLIs, models, limits and MCP servers, as they last said: the server has no CLIs of its own. These
    // GETs are open to any credential, so their `?refresh=1` is ignored here: reading every machine past its caches is
    // the owner's Rescan (POST /api/fleet/providers/rescan).
    providers: () => all.machineProviders.providers(false),
    agentModels: () => all.machineProviders.agentModels(false),
    providerLimits: () => all.machineProviders.providerLimits(false),
    userMcpServers: (provider) => all.machineProviders.userMcpServers(provider),
    askSettings: (input) => all.machineProviders.askSettings(input),
    // The model pickers' T3 Code models, from a machine whose T3 Code is connected: the server has none of its own.
    t3ModelCatalog: () => machineT3Catalog(all.fleet.list().machines, (machine) => all.remoteWork.t3Catalog(machine)),
    // Read in the background for every task with a thread: nothing to read is an answer, not an error.
    t3ThreadUsage: () => Promise.resolve(null),
    // A session's transcript is read on the machine it ran on, which must be connected and share its session history.
    // One that names no machine has its files nowhere this server can reach, wherever the caller is.
    readSessionTranscript: (ref, offset) =>
      ref.machine ? all.readSessionTranscript(ref, offset) : Promise.reject(noMachineRecorded(ref.sessionId)),
    sessionTranscript: (taskId, input) => all.sessionTranscript(taskId, input),
  };
  const refusals = Object.entries(CLOUD_STANDS).flatMap(([name, stands]: [string, Stands[keyof Integrations]]) => {
    if (typeof stands === "string") return [];
    return [[name, "rejects" in stands ? rejecting(stands.rejects) : throwing(stands.throws)]];
  });
  return { ...all, ...partly, ...(Object.fromEntries(refusals) as Partial<Integrations>) };
}

/**
 * The overrides of the cortex role, over a test's: everything that starts an agent, a shell, a terminal or git in a
 * project's folder refuses. Only the backup keeps a git, for its own clone. `gh` is kept where it is the user's own
 * (`isOwnComputer` in config.ts, ADR 0049).
 */
export function withoutComputer(overrides: IntegrationOverrides, { gh }: { gh: boolean }): IntegrationOverrides {
  const agent = rejecting("Running an agent");
  const projectGit = rejecting("Running git in a project's folder");
  return {
    ...overrides,
    headlessExecutor: { driverFor: headlessDriverFor, run: agent, realProcess: false },
    ...(gh ? {} : { runGh: rejecting("Running gh") }),
    runAgent: agent,
    runHeadless: agent,
    sailRunner: { start: agent },
    runGit: projectGit,
    sailGit: projectGit,
    // Its clone of the backup repository is the server's own, in the data dir (cloudBackup.ts).
    backupGit: overrides.runGit ?? defaultRunGit,
    runShell: rejecting("Running a shell command"),
    runScript: rejecting("Running a script"),
    spawnTerminal: rejecting("Opening a terminal"),
    readRemote: () => null,
    listMcpServers: () => Promise.resolve([]),
    listUserMcpServers: () => Promise.resolve(null),
  };
}

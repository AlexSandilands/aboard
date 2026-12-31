import type { StartLeaseDeps } from "../fleet/runner/startLease.ts";
import type { BoardScope } from "../boards/types.ts";
import type { EventBus } from "../bus.ts";
import type { Config } from "../config.ts";
import type { CloneRepo } from "../fleet/runner/checkouts.ts";
import type { RunProcess } from "../fleet/runner/detachedSessions.ts";
import type { LoginProbes } from "../fleet/runner/logins.ts";
import type { FolderLooks } from "../fleet/runner/folderLooks.ts";
import type { FolderGate } from "../fleet/runner/folderReads.ts";
import type { MachineOperation } from "../fleet/runner/operations.ts";
import type { OutwardDeps } from "../fleet/runner/outward.ts";
import type { KindProbes } from "../fleet/runner/machineKind.ts";
import type { ReadinessProbes } from "../fleet/runner/readiness.ts";
import type { SelfUpdateDeps } from "../fleet/runner/selfUpdate.ts";
import type { RunnerScope } from "../fleet/runner/types.ts";
import type { RunHost } from "../mcp/runTools.ts";
import type { RepoGate } from "../sail/repoGate.ts";
import type { Automation, Runner } from "../sail/types.ts";
import type { ServerMoveTiming } from "../serverMoves/sender.ts";
import type { Services } from "../services/types.ts";
import type { AgentModelProbes } from "./agents/agentModels.ts";
import type { ProcessProbe } from "./agents/agentSessions.ts";
import type { HeadlessDriver, RunAgent } from "./agents/headlessAgent.ts";
import type { HeadlessExecutor } from "./agents/headlessExecutor.ts";
import type { ClaudeMcpListing } from "./agents/headlessImport.ts";
import type { RunHeadless } from "./agents/headlessReview.ts";
import type { ProviderLimitProbes } from "./agents/providerLimits.ts";
import type { ProviderProbes } from "./agents/providers.ts";
import type { RunGit } from "./backup/backup.ts";
import type { RunGh } from "./git/gh.ts";
import type { GitHostActions } from "./git/gitHosts.ts";
import type { RunScript } from "./scriptRunner.ts";
import type { RunShell } from "./shellCommand.ts";
import type { SignInProvider } from "./signIn/types.ts";
import type { BoardAccessDeps } from "./agents/boardAccess.ts";
import type { MachineReads } from "./machineReads.ts";
import type { FetchFn } from "./t3/t3.ts";
import type { OpenSocket } from "./t3/t3Rpc.ts";
import type { SpawnTerminal, TerminalHost } from "./terminal.ts";
import type { Logger } from "./util.ts";
import type { AgentHarness } from "@repo/contracts";

// What createIntegrations is built from (index.ts): the server's config and services, and the overrides tests and the
// runner host pass in.

export interface IntegrationDeps {
  config: Pick<
    Config,
    | "dbPath"
    | "t3Home"
    | "pollers"
    | "sessionDirs"
    | "userHome"
    | "worktreesDir"
    | "attachmentsDir"
    | "port"
    | "webPort"
    | "role"
  > &
    Partial<
      Pick<
        Config,
        | "token"
        | "webDist"
        | "releaseUrl"
        | "harnessHomes"
        | "insideCortex"
        | "signIn"
        | "localRunner"
        | "bind"
        | "bucket"
        | "basePath"
        | "pagePath"
        | "boardRef"
      >
    > & {
      /** `<data dir>/repos`: where a runner clones the board's projects. */
      reposDir: string;
      /** This board's id (instance.ts), which owns its folder in the backup repo. */
      instanceId: string;
      /** `<data dir>/model-prices.json`; null keeps the fetched price list in memory only (an in-memory board). */
      modelPricesPath: string | null;
    };
  bus: EventBus;
  /** Late-bound: services are created after integrations (they read t3Status). */
  services: () => Services;
  /** The board's view of the server it shares with others; none for a runner, or a test of one board. */
  server?: Pick<BoardScope, "boardId" | "priceList" | "name" | "boards" | "readOnly" | "listCopyProblem"> &
    Partial<Pick<BoardScope, "gitLogins" | "machines" | "ownRunner" | "projectMoves" | "updater">>;
  /** A store's view of the runner it is in (fleet/runner/stores.ts); none for a board. */
  runner?: RunnerScope;
  /** What is read of this computer, shared by a runner's stores; this one's own unless set. */
  reads?: MachineReads;
}

/** Test seams: replace process spawning and network access. */
export interface IntegrationOverrides {
  /** The plain folders Sail's runs work in, shared by every board's store on one runner (fleet/runner/stores.ts). */
  plainFolders?: Set<string>;
  /** The machine's one fetch gate, shared the same way: two boards' runs in one checkout fetch in turn. */
  repoGate?: RepoGate;
  runGh?: RunGh;
  /** Runs a CLI's `mcp add` and `mcp remove` on a runner, for board access (agents/boardAccess.ts). */
  boardAccessRun?: BoardAccessDeps["run"];
  /** What a runner starts a session for a cloud board with: `sh`, tmux and `systemd-run`, and the platform it says. */
  detachedSessions?: { platform?: NodeJS.Platform; run?: RunProcess };
  fetch?: FetchFn;
  /** GitHub's GraphQL API; separate from `fetch`, which reaches T3 Code. */
  githubFetch?: FetchFn;
  /** Fetches LiteLLM's price list. The real `fetch` is passed here and nowhere else; tests pass a fake. */
  modelPricesFetch?: FetchFn;
  /** Reaches the bucket of a cloud server, which is there only when the config names one. */
  bucketFetch?: typeof fetch;
  /** Asks GitHub whether the backup repository is public (read by the board host, boards/host.ts). */
  backupFetch?: typeof fetch;
  /** Asks GitHub for the releases of Cortex itself (read by the board host, boards/host.ts). */
  updateFetch?: FetchFn;
  /** Tests: the version this server says it is, for what is newer; a build from source has none. */
  appVersion?: string;
  /** Reaches the other Cortex of a move of the whole server (ADR 0043). */
  moveFetch?: typeof fetch;
  /** Tests: a move of the whole server's tries and checks, spaced out over seconds on a real one. */
  serverMoveTiming?: ServerMoveTiming;
  /** A Cortex's own runner, which tests have none of otherwise. */
  cortexOwnRunner?: () => string | null;
  /** The id of the credential that runner connects with: `self` follows it, not the instance id (M1). */
  cortexOwnRunnerDevice?: () => string | null;
  /** What a runner says it is called on the owner's tailnet, for a server move to it (ADR 0043); none in tests. */
  tailnetName?: () => Promise<string | null>;
  /** Tests: stops a move of a project between boards at a point, as if the server died there (ADR 0040). */
  projectMoveCrash?: (point: "started" | "images" | "loaded" | "removed") => void;
  /** Tests: how long Sail waits after a change for more before it passes over the board (1s). */
  sailDebounceMs?: number;
  /** Tests: how long a project move waits for machines to say they stopped work on tasks they lost. */
  projectMoveSettleMs?: number;
  /** Tests: stops a bring of old boards after its `n`th board is listed, as if the server died there. */
  bringCrash?: (n: number) => void;
  /** Tests: the bytes left on the disk that `folder` is on, for a board file that a terminal sends. */
  freeSpace?: (folder: string) => number;
  /** The ssh the backup signs in to GitHub with: a command, as git runs it (read by the board host). */
  backupSsh?: string;
  openSocket?: OpenSocket;
  runHeadless?: RunHeadless;
  listMcpServers?: (cli: string | null, cwd: string) => Promise<string[] | ClaudeMcpListing>;
  /** The MCP servers in a provider's CLI, for a ticket import (listUserMcpServers); null when it can't say. */
  listUserMcpServers?: (provider: AgentHarness, cli: string | null, cwd?: string) => Promise<string[] | null>;
  /** Git for reading project folders: session launch, and the stats' commits (read by the services, see createContext). */
  runGit?: RunGit;
  /** The git the backup runs in its own clone (read by the board host); `runGit` is for the projects' folders. */
  backupGit?: RunGit;
  /** What provider detection runs: the CLIs and the MCP config files. */
  providerProbes?: Partial<ProviderProbes>;
  agentModelProbes?: Partial<AgentModelProbes>;
  /** What reading the providers' plan limits runs: the CLIs. */
  providerLimitProbes?: Partial<ProviderLimitProbes>;
  /** Process checks for agent sessions' status. */
  processProbe?: ProcessProbe;
  /** The machine "Open in terminal" runs on, and how it starts a terminal. */
  terminalHost?: () => TerminalHost;
  spawnTerminal?: SpawnTerminal;
  /** What run tools read instead of the git host (its CI too, when the fake has it). */
  gitHost?: RunHost;
  /** Carries out Sail's agent actions; replaces the T3 and headless runners entirely. */
  sailRunner?: Runner;
  /** What Sail's automations read and post instead of the git hosts. */
  sailGitHosts?: GitHostActions;
  /** Git for Sail's worktrees (the runner and their cleanup). */
  sailGit?: RunGit;
  /** Runs one headless Sail agent (`claude -p`) to the end. */
  runAgent?: RunAgent;
  /** Replaces the shared headless executor used by every headless call site (tests). */
  headlessExecutor?: HeadlessExecutor;
  /** Overrides which driver handles a harness in the shared headless executor (tests). */
  driverFor?: (harness: AgentHarness) => HeadlessDriver;
  /** Replaces the Sail catalogue (read by the services, see createContext). */
  automations?: readonly Automation[];
  /** Runs custom automations' shell commands (read by the services, see createContext). */
  runShell?: RunShell;
  /** Runs custom automations' scripts (read by the services, see createContext). */
  runScript?: RunScript;
  /** The clock for notifications (read by the services, see createContext). */
  now?: () => Date;
  /**
   * The monotonic clock Cortex's start grants are also timed on (read by the services, see createContext). Unset with
   * `now` set, `now` stands for both, so a test's clock moves them together.
   */
  mono?: () => number;
  /** Machines that connect. */
  fleet?: {
    /** How long a machine may be quiet before it counts as disconnected, and how often that is looked at. */
    contact?: { disconnectAfterMs?: number; lookEveryMs?: number };
    /** The first wait before a machine that didn't answer is asked again, which doubles from there (2s). */
    retryMs?: number;
    /** How long one read of a machine's log is held open while it has nothing to say (8s). */
    pollWaitMs?: number;
  };
  /** A runner's own checks and update: the programs it probes for logins, and what an update downloads and runs. */
  runnerHost?: {
    logins?: Partial<LoginProbes>;
    readiness?: Partial<ReadinessProbes>;
    kind?: Partial<KindProbes>;
    update?: Partial<SelfUpdateDeps>;
    clone?: CloneRepo;
    /** The timing of the connection it opens to its board (server.ts). */
    outward?: Pick<OutwardDeps, "fileCheckMs" | "pingEveryMs" | "heartbeatEveryMs" | "retryDelay" | "hold">;
    /** The operations task-less jobs may name, instead of machineOperations'. */
    operations?: readonly MachineOperation[];
    /** The folder machine-wide operations run in, instead of the user's home. */
    home?: () => string;
    /** Opens a project's folder before any work in it (fleet/runner/folderReads.ts). */
    folderGate?: FolderGate;
    /** Looks the projects' folders up (fleet/runner/folderLooks.ts). */
    folderLooks?: FolderLooks;
    /** The start lease's clocks, wait and length (fleet/runner/startLease.ts). */
    startLease?: Pick<StartLeaseDeps, "now" | "mono" | "sleep" | "grantMs">;
  };
  /** The repository a folder's `origin` names, read on the spot (read by the services, see createContext). */
  readRemote?: (workspaceRoot: string) => { remote: string; remoteUrl: string } | null;
  /** A cloud server's sign-in service (read by the app, see createContext). */
  signInProvider?: SignInProvider;
  log?: Logger;
  /** Where startServer sweeps the folders dead processes' ACP runs left behind: the temp folder unless set; null skips it. */
  acpTempDir?: string | null;
}

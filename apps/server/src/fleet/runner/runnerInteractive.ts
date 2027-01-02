import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  AgentSessionRef,
  BRAND,
  type AgentHarness,
  ConnectMachineT3Input,
  MachineDetachedSessionRequest,
  MachineSessionRequest,
  MachineT3Request,
  isRunningSession,
  newSessionArgv,
  resumeArgv,
  taskLabel,
  taskNumberValue,
  type CarriedTask,
  type CopiedProject,
  type Project,
  type ConnectMachineT3Result,
  type MachineSessionOpened,
  type MachineSessionOptions,
  type MachineSessionResult,
  type MachineT3Status,
  type T3Access,
  type T3IntegrationStatus,
  type TaskLink,
  type TaskSummary,
  taskTarget,
} from "@repo/contracts";
import { createWorktree, removeWorktree } from "../../sail/worktrees.ts";
import { AppError } from "../../errors.ts";
import { RunAbandonedError } from "../../sail/types.ts";
import type { FolderGate } from "./folderReads.ts";
import { openProjectFolder } from "./projectFolders.ts";
import { isPlainFolder } from "../../services/projects.ts";
import type { Services } from "../../services/types.ts";
import type { RunGit } from "../../integrations/backup/backup.ts";
import { tmuxSessionName } from "../../integrations/remoteTerminal.ts";
import { otherBoardsIn } from "../../integrations/agents/userMcp.ts";
import { defaultBaseRefOf, readBranches } from "../../integrations/git/taskBranches.ts";
import { isT3TokenRefusal, type T3Integration } from "../../integrations/t3/t3.ts";
import { logInfo, messageOf } from "../../integrations/util.ts";
import {
  cantStart,
  cliStatuses,
  detachedSessionScript,
  findCommands,
  startDetached,
  tmuxState,
  type DetachedHost,
} from "./detachedSessions.ts";
import type { CarriedLinker } from "./carriedLinks.ts";
import type { LeasedJob, StartLease } from "./startLease.ts";

// Interactive work Cortex starts on this runner (docs/features/fleet.md#interactive-work): threads in this machine's
// own T3 Code, and CLI sessions started here in a detached tmux session (detachedSessions.ts), for a task it holds. The
// launch dialogs' project options are asked before any hand-over, with the project (and a folder project's folder) sent.
// Both answer at once, unlike a job: the board's dialog is waiting.

/** A start's lease as interactive work holds it: refused once, it says so (`refused`); `end` once the start is over. */
interface InteractiveLease {
  check(): Promise<void>;
  refused: boolean;
  end(): void;
}

export interface RunnerInteractive {
  t3(request: unknown): Promise<unknown>;
  /** Whether a start Cortex sent for the task, under its lease, is still under way here. */
  startingFor(taskId: string): boolean;
  /** This machine's own T3 Code, as `/fleet/status` reports it. */
  t3Status(): MachineT3Status;
  /**
   * Connects this machine's T3 Code from a pairing link or token the board passed on (`POST /fleet/t3/connect`).
   */
  connectT3(request: unknown): Promise<ConnectMachineT3Result>;
  session(request: unknown): Promise<MachineSessionResult>;
  /**
   * `POST /fleet/sessions/detached`: a cloud board's launch dialog options here, opening a session again, and starting a
   * planning session for several tasks.
   */
  detached(request: unknown): Promise<MachineSessionOptions | MachineSessionOpened | MachineSessionResult>;
  /**
   * The tmux session the board opened for a session that links itself (Codex picks its own id), so the link it makes
   * here records it. By the launch token its prompt gave it when it passes one: for the same CLI, and once for each task
   * it was opened for (a planning session has several).
   * Without one, guessed only when exactly one terminal for that CLI and folder is waiting, opened lately, and the
   * session isn't linked here yet. Null otherwise: opening the link then resumes the session by its id. With `keep`
   * the terminal stays waiting, for a link that is passed on to Cortex and may still be refused there.
   */
  terminalFor(session: SelfLinkingSession, opts?: { keep?: boolean }): string | null;
}

/** A session linking itself on this machine, as the `link` tool has it. */
export interface SelfLinkingSession {
  taskId: string;
  harness: AgentHarness;
  sessionId: string;
  cwd: string;
  launch?: string | undefined;
}

/** How long a terminal waits for the session the board gave its launch token to link itself. */
const LAUNCH_TOKEN_WINDOW_MS = 60 * 60_000;
/**
 * How long a terminal may be guessed for a session that links itself without a token. A session the board starts does
 * it with its first message, so a guess any later is more likely to be another session's.
 */
const SELF_LINK_GUESS_MS = 10 * 60_000;

/** A terminal the board opened here for a session that links itself, until the session does. */
interface AwaitingTerminal {
  tmux: string;
  at: number;
  /** The tasks it was opened for that the session hasn't linked itself to yet. */
  taskIds: Set<string>;
  /** The session that linked itself first; only that one links itself to the rest. */
  sessionId: string | null;
  harness: AgentHarness;
  cwd: string;
  launch: string | null;
}

/** The branch prefix of a session's worktree: `<brand>/<task#>-<id>`, apart from Sail's. */
export const SESSION_BRANCH_PREFIX = `${BRAND.id}/`;

/** What `/fleet/status` says of a T3 Code, from its integration's status and what the stored token allows. */
export function machineT3Status(status: T3IntegrationStatus, tokenSet: boolean, access: T3Access): MachineT3Status {
  if (!status.detected) return { state: "not-running", detail: status.error };
  if (!tokenSet) return { state: "not-connected", detail: null };
  if (status.liveStatus === "error") {
    // Only a refused token needs a new pairing link; T3 Code not answering (restarting, say) is said as it is.
    return isT3TokenRefusal(status.error)
      ? { state: "error", detail: status.error }
      : { state: "not-running", detail: status.error };
  }
  // Not polled yet counts as working: the poll runs every 20 seconds on a runner, and an error shows then.
  return { state: access === "read-only" ? "read-only" : "connected", detail: null };
}

export function createRunnerInteractive(deps: {
  services: () => Services;
  t3: Pick<
    T3Integration,
    | "launchOptions"
    | "projectLaunchOptions"
    | "startThread"
    | "launchTaskThread"
    | "startCarriedThread"
    | "startProjectThread"
    | "launchCarriedThread"
    | "sendToThread"
    | "status"
    | "connect"
    | "modelCatalog"
  >;
  runGit: RunGit;
  /** Where this runner keeps worktrees; sessions' go in its `sessions` folder, as on a board. */
  worktreesDir: string;
  /** This machine, as a link made here names it. */
  machine: () => { id: string; name: string };
  /**
   * The start lease of a start Cortex sent with the task's count (ADR 0048, `startLeaseFor`); absent where nothing is
   * leased (a board's own runner).
   */
  leases?: (job: LeasedJob) => StartLease;
  /** Starts sessions here by itself, for a cloud board; absent where that can't be done. */
  detached?: DetachedHost;
  /**
   * Sends what this machine started for a carried task to Cortex as a link too, in case the answer that carries it is
   * lost; absent where nothing is carried.
   */
  linker?: CarriedLinker;
  /** As runnerWork's: a task's target branch is there to start from, or the start is refused with why. */
  readyTarget?: (task: TaskSummary, starts: boolean, stillAllowed?: () => Promise<void>) => Promise<void>;
  /** This runner's own MCP endpoint, given to a CLI it starts. */
  mcpUrl?: () => string;
  /** The token that endpoint asks for, when the runner's server has one. */
  mcpToken?: () => string | null;
  /** Opens a project's folder before a session starts in it; the runner's own unless a test sets it. */
  folderGate?: FolderGate;
  now?: () => number;
}): RunnerInteractive {
  const now = deps.now ?? Date.now;
  /** Terminals the board opened here for sessions that will link themselves, by their tmux session. */
  const awaiting = new Map<string, AwaitingTerminal>();
  const forgetStale = () => {
    for (const [tmux, terminal] of awaiting) if (now() - terminal.at > LAUNCH_TOKEN_WINDOW_MS) awaiting.delete(tmux);
  };
  /** Whether this machine has a link for the session already: it linked itself before, from its own terminal. */
  const linkedAlready = (harness: AgentHarness, sessionId: string): boolean =>
    deps
      .services()
      .links.listByKind("agent_session")
      .some(
        (l) =>
          l.kind === "agent_session" &&
          l.ref.harness === harness &&
          l.ref.sessionId.toLowerCase() === sessionId.toLowerCase(),
      );
  /**
   * The task a request is for, as it came with it: this machine keeps no copy of the board's tasks (ADR 0042), so a
   * request without it is from a board too old to send it.
   */
  const taskFor = async (carried: CarriedTask | undefined): Promise<TaskSummary> => {
    if (!carried) throw new AppError("CONFLICT", "The request came without its task; update the board");
    return deps.services().workingCopies.carried(carried);
  };

  /** One of the task's links, from what the board sent of it. */
  const linkOf = (linkId: string, carried: CarriedTask | undefined): TaskLink | null => {
    return carried?.task.links.find((l) => l.id === linkId) ?? null;
  };

  const detachedHost = (): DetachedHost => {
    if (!deps.detached || !deps.mcpUrl) {
      throw new AppError("VALIDATION", `${deps.machine().name} can't start a session by itself`);
    }
    return deps.detached;
  };

  /** tmux's path here, or why a session with `harness` can't start: asked before anything is made for it. */
  const readyToStart = async (harness: AgentHarness): Promise<string> => {
    const host = detachedHost();
    const found = await findCommands(host);
    const reason = cantStart(host, found, harness);
    if (reason) throw new AppError("VALIDATION", reason);
    return found.get("tmux")!;
  };

  /** Starts a CLI in its tmux session here; a session that links itself has its terminal wait for that meanwhile. */
  const startCli = async (input: {
    harness: AgentHarness;
    sessionId: string | null;
    label: string;
    tmux: string;
    tmuxPath: string;
    cwd: string;
    start: NonNullable<MachineSessionRequest["start"]>;
    beforeStart?: () => Promise<void>;
  }): Promise<void> => {
    const { harness, cwd, tmux, start } = input;
    const argv = newSessionArgv({
      harness,
      sessionId: input.sessionId,
      model: start.model,
      effort: start.effort,
      permissions: start.permissions,
      name: input.label,
      prompt: start.prompt,
    });
    try {
      await startDetached(detachedHost(), {
        tmux,
        cwd,
        tmuxPath: input.tmuxPath,
        ...(input.beforeStart ? { beforeStart: input.beforeStart } : {}),
        script: detachedSessionScript({
          cwd,
          argv,
          mcpUrl: deps.mcpUrl!(),
          mcpToken: deps.mcpToken?.() ?? null,
          hidden: await otherBoardsIn(harness, homedir(), cwd, deps.mcpUrl!()),
        }),
      });
    } catch (error) {
      awaiting.delete(tmux);
      throw error;
    }
  };

  /** Gives a waiting terminal to the session for one of its tasks; it stops waiting once it has none left. */
  const take = (terminal: AwaitingTerminal, session: SelfLinkingSession): void => {
    terminal.sessionId = session.sessionId.toLowerCase();
    terminal.taskIds.delete(session.taskId);
    if (terminal.taskIds.size === 0) awaiting.delete(terminal.tmux);
  };

  const t3Status = (): MachineT3Status => {
    const settings = deps.services().settings;
    return machineT3Status(deps.t3.status(), settings.t3Token() !== null, settings.t3Access());
  };

  /**
   * The board's project here, by its id: its checkout, or for a folder project (no repository) the board sent, the
   * project at that folder, which a machine that has run none of its tasks yet makes now.
   */
  const projectHere = async (projectId: string, sent: CopiedProject | undefined): Promise<Project | null> => {
    const s = deps.services();
    // Cortex's word on a folder project's folder comes first: the owner may have pointed it elsewhere since it was
    // mapped here, which folderProject follows (and judges), as a carried task's start does.
    if (sent?.folder && sent.id === projectId && sent.remote === null) return s.workingCopies.folderProject(sent);
    return s.workingCopies.boardProjects().find((p) => p.boardId === projectId)?.project ?? null;
  };

  const notSetUp = () => new AppError("CONFLICT", `That project isn't set up on ${deps.machine().name}`);

  /** Leased starts under way, by task: clean-up of the task is refused meanwhile (`startingFor`). */
  const starting = new Map<string, number>();
  /**
   * A start's lease, for one Cortex sent with the task's count; null for one without. Its refusal answers the board's
   * dialog as a conflict, with why. The start counts as under way from here until `underLease` ends it: its grant may be
   * asked and used until then, so the task isn't cleaned up and handed back meanwhile.
   */
  const leaseFor = (taskId: string, fence: number | undefined): InteractiveLease | null => {
    if (fence === undefined || !deps.leases) return null;
    const lease = deps.leases({ id: `interactive-${crypto.randomUUID()}`, taskId, fence });
    starting.set(taskId, (starting.get(taskId) ?? 0) + 1);
    let ended = false;
    const leased: InteractiveLease = {
      refused: false,
      check: () =>
        lease.check().catch((error: unknown) => {
          if (error instanceof RunAbandonedError) {
            leased.refused = true;
            throw new AppError("CONFLICT", `Not started: ${error.message}`);
          }
          throw error;
        }),
      end: () => {
        if (ended) return;
        ended = true;
        const left = (starting.get(taskId) ?? 1) - 1;
        if (left > 0) starting.set(taskId, left);
        else starting.delete(taskId);
      },
    };
    return leased;
  };
  /** Runs a start under its lease, which ends with it however it ends. */
  const underLease = async <T>(lease: InteractiveLease | null, run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } finally {
      lease?.end();
    }
  };

  /** The task's folder here, opened before git is started in it; null for a project with none. */
  const openRoot = async (task: TaskSummary): Promise<string | null> => {
    const root = deps.services().projects.get(task.projectId).workspaceRoot;
    if (root) await openProjectFolder(root, { gate: deps.folderGate });
    return root;
  };

  /** Before a worktree is made from the task's target branch: it is there to start from (`readyTarget`). */
  const readyBase = async (task: TaskSummary, baseRef: string | null | undefined): Promise<void> => {
    if (!baseRef || baseRef.replace(/^origin\//, "") !== taskTarget(task).branch) return;
    await openRoot(task);
    await deps.readyTarget?.(task, true);
  };

  /**
   * A planning session for several of a project's tasks (ADR 0064): in the project's own folder, as it writes no code.
   * Under no start lease: nothing is handed over, so no task can have moved from here meanwhile.
   */
  const planHere = async (
    request: Extract<MachineDetachedSessionRequest, { op: "plan" }>,
  ): Promise<MachineSessionResult> => {
    const { harness, sessionId, tmux, label } = request;
    const tmuxPath = await readyToStart(harness);
    const cwd = (await projectHere(request.projectId, request.project))?.workspaceRoot;
    if (!cwd) throw notSetUp();
    await openProjectFolder(cwd, { gate: deps.folderGate });
    if (!existsSync(cwd)) throw new AppError("VALIDATION", `The project's folder no longer exists: ${cwd}`);
    if (!sessionId) {
      const taskIds = new Set(request.taskIds);
      const launch = request.launch ?? null;
      awaiting.set(tmux, { tmux, at: now(), taskIds, sessionId: null, harness, cwd, launch });
    }
    await startCli({ harness, sessionId, label, tmux, tmuxPath, cwd, start: request.start });
    logInfo(console, "sessions", `started ${harness} to plan ${request.taskIds.length} task(s) in tmux ${tmux}`);
    const session: AgentSessionRef | null = sessionId
      ? { harness, sessionId, cwd, machine: deps.machine(), tmux }
      : null;
    if (session) {
      for (const taskId of request.taskIds) {
        void deps.linker?.link(taskId, { agentSession: session, label }, request.actor);
      }
    }
    return { cwd, branch: null, linkId: null, session };
  };

  return {
    async t3(raw) {
      const request = MachineT3Request.parse(raw);
      // For no task: the board's model pickers, Cortex having no T3 Code of its own.
      if (request.op === "catalog") return deps.t3.modelCatalog();
      if (request.op === "projectOptions") {
        // A task the board hands over only once a session starts from these (ADR 0020): by its project here.
        const project = await projectHere(request.projectId, request.project);
        if (!project?.workspaceRoot) throw notSetUp();
        return deps.t3.projectLaunchOptions(project.id, {
          task: request.task,
          ...(request.choice ? { choice: request.choice } : {}),
        });
      }
      if (request.op === "plan") {
        const project = await projectHere(request.projectId, request.project);
        if (!project?.workspaceRoot) throw notSetUp();
        const thread = await deps.t3.startProjectThread(project.id, request.input);
        for (const taskId of request.taskIds) {
          const link = { t3Thread: thread, label: request.input.title, planning: true as const };
          void deps.linker?.link(taskId, link, request.actor);
        }
        return { thread };
      }
      const task = await taskFor(request.carried);
      // A start Cortex sent with the task's count goes only under a start lease at it (ADR 0048): asked first, which
      // makes a move of the task wait for it, and again as T3 Code's launch or message goes.
      const lease = request.op === "options" ? null : leaseFor(task.id, request.fence);
      const lastWord = lease ? () => lease.check() : undefined;
      return underLease(lease, async () => {
        await lease?.check();
        switch (request.op) {
          case "options":
            return deps.t3.projectLaunchOptions(task.projectId, {
              task: { labels: task.labels, suggestedModel: task.suggestedModel },
              ...(request.choice ? { choice: request.choice } : {}),
            });
          case "start": {
            // A thread from origin's copy of a branch (a task moved here): fetched first, as a worktree the
            // board's sessions make here is, so it starts from what the machine it came from pushed.
            const workspace = request.input.workspace;
            if (workspace.mode === "new_worktree") await readyBase(task, workspace.baseRef);
            if (workspace.mode === "new_worktree" && workspace.baseRef?.startsWith("origin/")) {
              const root = await openRoot(task);
              if (root) await deps.runGit(["fetch", "--quiet", "origin"], root).catch(() => null);
            }
            // The thread goes back, and the board links it; and is linked from here too, in case that answer is lost.
            const started = await deps.t3.startCarriedThread(
              task,
              request.input,
              lastWord ? { beforeLaunch: lastWord } : {},
            );
            void deps.linker?.link(task.id, { t3Thread: started.thread }, request.actor);
            return started;
          }
          case "launch": {
            const { workspace, ...input } = request.input;
            if (workspace?.mode === "new_worktree") {
              throw new AppError("VALIDATION", "A thread started without the dialog makes its own new worktree");
            }
            if (!workspace) await readyBase(task, input.baseRef);
            // The board built the choice from its own settings and the hand-off; this machine only carries it out.
            const launch = {
              ...input,
              ...(workspace ? { workspace } : {}),
              ...(lastWord ? { beforeLaunch: lastWord } : {}),
            };
            const launched = await deps.t3.launchCarriedThread(task, launch);
            void deps.linker?.link(task.id, { t3Thread: launched.thread }, request.actor);
            return launched;
          }
          case "message": {
            const link = linkOf(request.linkId, request.carried);
            if (link?.kind !== "t3_thread") {
              throw new AppError("NOT_FOUND", "That thread isn't linked to this task");
            }
            await deps.t3.sendToThread(link, request.text, request.commandId, lastWord ? { beforeSend: lastWord } : {});
            return { sent: true };
          }
        }
      });
    },
    t3Status,
    async connectT3(raw) {
      const { value } = ConnectMachineT3Input.parse(raw);
      let result: Awaited<ReturnType<typeof deps.t3.connect>>;
      try {
        result = await deps.t3.connect(value);
      } catch (error) {
        logInfo(console, "t3", `the board's request to connect T3 Code failed: ${messageOf(error)}`);
        throw error;
      }
      const status = t3Status();
      logInfo(
        console,
        "t3",
        `connected T3 Code at the board's request: ${status.state}${result.warning ? ` (${result.warning})` : ""}`,
      );
      return { t3: status, warning: result.warning ?? null };
    },
    async session(raw) {
      const request = MachineSessionRequest.parse(raw);
      const task = await taskFor(request.carried);
      // Under a start lease at the count Cortex sent it with (ADR 0048), asked again right before a CLI it starts.
      const lease = leaseFor(task.id, request.fence);
      return underLease(lease, async () => {
        await lease?.check();
        const s = deps.services();
        const { start } = request;
        if (start && !request.tmux) throw new AppError("VALIDATION", "A session started here needs its tmux session");
        // Checked before the worktree is made, so a machine without tmux or the CLI is left as it was.
        const tmuxPath = start ? await readyToStart(request.harness) : null;
        const project = s.projects.get(task.projectId);
        const root = project.workspaceRoot;
        if (!root) throw new AppError("VALIDATION", `${project.title} has no repository on this machine`);
        await openProjectFolder(root, { gate: deps.folderGate });
        let cwd = root;
        let branch: string | null = null;
        // A folder in no git repository (a project keyed by its folder here) has no worktrees: the session works in
        // the folder itself.
        if (request.workspace.mode === "new_worktree" && !isPlainFolder(root)) {
          // The board names a branch as its own checkout has it; this machine builds on origin's copy, after a fetch.
          const baseRef = request.workspace.baseRef?.replace(/^origin\//, "") ?? null;
          await lease?.check();
          await readyBase(task, baseRef);
          try {
            const worktree = await createWorktree(deps.runGit, {
              repo: root,
              root: join(deps.worktreesDir, "sessions"),
              taskNumber: taskNumberValue(task),
              runId: request.sessionId ?? crypto.randomUUID(),
              ...(baseRef ? { baseRef, baseFromOrigin: true } : {}),
              branchPrefix: SESSION_BRANCH_PREFIX,
            });
            cwd = worktree.path;
            branch = worktree.branch;
          } catch (error) {
            throw new AppError(
              "VALIDATION",
              `Couldn't make the worktree on ${deps.machine().name}: ${messageOf(error)}`,
            );
          }
        }
        // The task has no copy here: the session goes back, and the board links it. A CLI that picks its own id links
        // itself, as on a board.
        const session: AgentSessionRef | null = request.sessionId
          ? {
              harness: request.harness,
              sessionId: request.sessionId,
              cwd,
              machine: deps.machine(),
              ...(request.tmux ? { tmux: request.tmux } : {}),
            }
          : null;
        if (!request.sessionId && request.tmux) {
          awaiting.set(request.tmux, {
            tmux: request.tmux,
            at: now(),
            taskIds: new Set([task.id]),
            sessionId: null,
            harness: request.harness,
            cwd,
            launch: request.launch ?? null,
          });
        }
        if (start && tmuxPath && request.tmux) {
          try {
            await startCli({
              harness: request.harness,
              sessionId: request.sessionId,
              label: request.label,
              tmux: request.tmux,
              tmuxPath,
              cwd,
              start,
              ...(lease ? { beforeStart: () => lease.check() } : {}),
            });
          } catch (error) {
            // Refused by its lease, nothing started, nor may on this machine: the worktree made for it goes. Otherwise
            // it stays, for a second try to find.
            if (lease?.refused && branch !== null) {
              await removeWorktree(deps.runGit, cwd, {
                branchPrefixes: [SESSION_BRANCH_PREFIX],
              }).catch((cleanup: unknown) =>
                logInfo(
                  console,
                  "sessions",
                  `couldn't remove the refused session's worktree ${cwd}: ${messageOf(cleanup)}`,
                ),
              );
            }
            throw error;
          }
          logInfo(console, "sessions", `started ${request.harness} for ${taskLabel(task)} in tmux ${request.tmux}`);
        }
        // Linked from here too, in case the answer that carries it is lost.
        if (session) void deps.linker?.link(task.id, { agentSession: session, label: request.label }, request.actor);
        return { cwd, branch, linkId: null, session };
      });
    },
    async detached(raw) {
      const request = MachineDetachedSessionRequest.parse(raw);
      const host = detachedHost();
      if (request.op === "options") {
        const root = (await projectHere(request.projectId, request.project))?.workspaceRoot;
        if (!root) throw notSetUp();
        await openProjectFolder(root, { gate: deps.folderGate });
        const [found, { isRepo, branches, defaultBranch }] = await Promise.all([
          findCommands(host),
          readBranches(deps.runGit, root),
        ]);
        return {
          workspaceRoot: root,
          isRepo,
          branches,
          defaultBaseRef: defaultBaseRefOf(branches, defaultBranch),
          clis: cliStatuses(host, found),
        };
      }
      if (request.op === "plan") return planHere(request);
      const task = await taskFor(request.carried);
      const link = linkOf(request.linkId, request.carried);
      // Resuming an ended session is a start: under a start lease at the count Cortex sent it with (ADR 0048).
      const lease = leaseFor(task.id, request.fence);
      return underLease(lease, async () => {
        if (link?.kind !== "agent_session") {
          throw new AppError("NOT_FOUND", "That session isn't linked to this task");
        }
        const parsed = AgentSessionRef.safeParse(link.ref);
        if (!parsed.success) throw new AppError("VALIDATION", "The link's session id or folder isn't valid");
        const ref = parsed.data;
        if (ref.machine && ref.machine.id !== deps.machine().id) {
          throw new AppError("CONFLICT", `This session ran on ${ref.machine.name}, not on ${deps.machine().name}`);
        }
        const tmux = ref.tmux ?? tmuxSessionName(ref.sessionId);
        const tmuxPath = await readyToStart(ref.harness);
        const state = await tmuxState(host, tmux, tmuxPath);
        if (state === "running") return { state: "running", tmux };
        // Running outside tmux (started on the machine itself, say): a second CLI on one history would be two writers.
        if (isRunningSession(link.snapshot?.status)) {
          throw new AppError("CONFLICT", `The session is still running on ${deps.machine().name}, outside tmux`);
        }
        await openProjectFolder(ref.cwd, { gate: deps.folderGate });
        if (!existsSync(ref.cwd)) throw new AppError("VALIDATION", `The session's folder no longer exists: ${ref.cwd}`);
        await lease?.check();
        await startDetached(host, {
          tmux,
          cwd: ref.cwd,
          tmuxPath,
          ...(lease ? { beforeStart: () => lease.check() } : {}),
          script: detachedSessionScript({
            cwd: ref.cwd,
            argv: resumeArgv(ref, "resume"),
            mcpUrl: deps.mcpUrl!(),
            mcpToken: deps.mcpToken?.() ?? null,
            hidden: await otherBoardsIn(ref.harness, homedir(), ref.cwd, deps.mcpUrl!()),
          }),
        });
        logInfo(console, "sessions", `resumed ${ref.harness} session ${ref.sessionId} in tmux ${tmux}`);
        return { state: "resumed" as const, tmux };
      });
    },
    startingFor: (taskId) => starting.has(taskId),
    terminalFor(session, opts) {
      forgetStale();
      if (session.launch) {
        // Exact: the token the board gave this terminal, for the tasks and CLI it opened it for, used once for each task
        // and by one session.
        const found = [...awaiting.values()].find((t) => t.launch === session.launch);
        if (!found?.taskIds.has(session.taskId) || found.harness !== session.harness) return null;
        if (found.sessionId && found.sessionId !== session.sessionId.toLowerCase()) return null;
        if (!opts?.keep) take(found, session);
        return found.tmux;
      }
      // The marked fallback, for a session that passed no token (a board or prompt from before them): only when it
      // can't be the wrong terminal, and never for a session linking itself again.
      const candidates = [...awaiting.values()].filter((t) => t.harness === session.harness && t.cwd === session.cwd);
      const only = candidates.length === 1 ? candidates[0]! : null;
      if (!only || now() - only.at > SELF_LINK_GUESS_MS || linkedAlready(session.harness, session.sessionId)) {
        return null;
      }
      if (!opts?.keep) awaiting.delete(only.tmux);
      return only.tmux;
    },
  };
}

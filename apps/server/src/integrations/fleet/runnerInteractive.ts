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
  type ConnectMachineT3Result,
  type MachineSessionOpened,
  type MachineSessionOptions,
  type MachineSessionResult,
  type MachineT3Status,
  type T3Access,
  type T3IntegrationStatus,
  type TaskLink,
  type TaskSummary,
} from "@repo/contracts";
import { createWorktree } from "../../sail/worktrees.ts";
import { AppError } from "../../errors.ts";
import { isPlainFolder } from "../../services/projects.ts";
import type { Services } from "../../services/types.ts";
import type { RunGit } from "../backup.ts";
import { tmuxSessionName } from "../remoteTerminal.ts";
import { otherBoardsIn } from "../userMcp.ts";
import { defaultBaseRefOf, readBranches } from "../sessionLaunch.ts";
import { isT3TokenRefusal, type T3Integration } from "../t3.ts";
import { logInfo, messageOf } from "../util.ts";
import {
  cantStart,
  cliStatuses,
  detachedSessionScript,
  findCommands,
  startDetached,
  tmuxState,
  type DetachedHost,
} from "./detachedSessions.ts";

// Interactive work a board starts on a task this runner holds (docs/features/fleet.md#interactive-work):
// threads in this machine's own T3 Code, and the folder and link of a CLI session the board then opens over SSH, or,
// for a cloud board, which has no terminal, starts here in a detached tmux session (detachedSessions.ts).
// Both answer at once, unlike a job: the board's dialog is waiting.

export interface RunnerInteractive {
  t3(request: unknown): Promise<unknown>;
  /** This machine's own T3 Code, as `/fleet/status` reports it. */
  t3Status(): MachineT3Status;
  /**
   * Connects this machine's T3 Code from a pairing link or token the board passed on (`POST /fleet/t3/connect`).
   * Refused on a runner a board hosts, which takes that board's connection.
   */
  connectT3(request: unknown): Promise<ConnectMachineT3Result>;
  session(request: unknown): Promise<MachineSessionResult>;
  /** `POST /fleet/sessions/detached`: a cloud board's launch dialog options here, and opening a session again. */
  detached(request: unknown): Promise<MachineSessionOptions | MachineSessionOpened>;
  /**
   * The tmux session the board opened for a session that links itself (Codex picks its own id), so the link it makes
   * here records it. By the launch token its prompt gave it when it passes one: single use, for the same task and CLI.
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
  taskId: string;
  harness: AgentHarness;
  cwd: string;
  launch: string | null;
}

/** The branch prefix of a session's worktree, as on a board (integrations/sessionLaunch.ts). */
export const SESSION_BRANCH_PREFIX = `${BRAND.id}/`;

/** What `/fleet/status` says of a T3 Code, from its integration's status and what the stored token allows. */
export function machineT3Status(status: T3IntegrationStatus, tokenSet: boolean, access: T3Access): MachineT3Status {
  if (!status.detected) return { state: "not-running", detail: null };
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
    | "launchCarriedThread"
    | "sendToThread"
    | "status"
    | "connect"
  >;
  /** Set on a runner a board hosts: it uses that board's T3 Code connection, which overwrites its own. */
  hosted?: boolean;
  runGit: RunGit;
  /** Where this runner keeps worktrees; sessions' go in its `sessions` folder, as on a board. */
  worktreesDir: string;
  /** This machine, as a link made here names it. */
  machine: () => { id: string; name: string };
  /** Starts sessions here by itself, for a cloud board; absent where that can't be done. */
  detached?: DetachedHost;
  /** This runner's own MCP endpoint, given to a CLI it starts. */
  mcpUrl?: () => string;
  /** The token that endpoint asks for, when the runner's server has one. */
  mcpToken?: () => string | null;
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
  /** The task, checked to be one this machine holds: anything else is the board's to act on. */
  const held = (taskId: string) => {
    const s = deps.services();
    if (s.workingCopies.role(taskId) !== "held") {
      let label = "That task";
      try {
        label = taskLabel(s.tasks.summary(taskId));
      } catch {
        // Not a task this machine has at all.
      }
      throw new AppError("CONFLICT", `${label} isn't held by this machine`);
    }
    return s.tasks.summary(taskId);
  };

  /** The task a request is for: the one it carries, else this machine's copy, which it must hold. */
  const taskFor = (taskId: string, carried: CarriedTask | undefined): TaskSummary =>
    carried ? deps.services().workingCopies.carried(carried) : held(taskId);

  /** One of the task's links, from what Cortex sent of it or from this machine's copy. */
  const linkOf = (taskId: string, linkId: string, carried: CarriedTask | undefined): TaskLink | null => {
    if (carried) return carried.task.links.find((l) => l.id === linkId) ?? null;
    const link = deps.services().links.get(linkId);
    return link.taskId === taskId ? link : null;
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

  const t3Status = (): MachineT3Status => {
    const settings = deps.services().settings;
    return machineT3Status(deps.t3.status(), settings.t3Token() !== null, settings.t3Access());
  };

  return {
    async t3(raw) {
      const request = MachineT3Request.parse(raw);
      if (request.op === "projectOptions") {
        // A task the board hands over only once a session starts from these (ADR 0020): by its project here.
        const project = deps
          .services()
          .workingCopies.boardProjects()
          .find((p) => p.boardId === request.projectId)?.project;
        if (!project?.workspaceRoot) {
          throw new AppError("CONFLICT", `That project isn't set up on ${deps.machine().name}`);
        }
        return deps.t3.projectLaunchOptions(project.id, {
          task: request.task,
          ...(request.choice ? { choice: request.choice } : {}),
        });
      }
      const task = taskFor(request.taskId, request.carried);
      switch (request.op) {
        case "options":
          if (!request.carried) return deps.t3.launchOptions(request.taskId, request.choice);
          return deps.t3.projectLaunchOptions(task.projectId, {
            task: { labels: task.labels, suggestedModel: task.suggestedModel },
            ...(request.choice ? { choice: request.choice } : {}),
          });
        case "start": {
          // A thread from origin's copy of a branch (a task moved here, #234): fetched first, as a worktree the
          // board's sessions make here is, so it starts from what the machine it came from pushed.
          const workspace = request.input.workspace;
          if (workspace.mode === "new_worktree" && workspace.baseRef?.startsWith("origin/")) {
            const root = deps.services().projects.get(task.projectId).workspaceRoot;
            if (root) await deps.runGit(["fetch", "--quiet", "origin"], root).catch(() => null);
          }
          // A Cortex's task: the thread goes back, and Cortex links it.
          if (request.carried) return deps.t3.startCarriedThread(task, request.input);
          return deps.t3.startThread(request.taskId, request.input, request.actor);
        }
        case "launch": {
          const { workspace, ...input } = request.input;
          if (workspace?.mode === "new_worktree") {
            throw new AppError("VALIDATION", "A thread started without the dialog makes its own new worktree");
          }
          // The board built the choice from its own settings and the hand-off; this machine only carries it out.
          const launch = { ...input, ...(workspace ? { workspace } : {}) };
          if (request.carried) return deps.t3.launchCarriedThread(task, launch);
          return deps.t3.launchTaskThread(request.taskId, launch, request.actor);
        }
        case "message": {
          const link = linkOf(request.taskId, request.linkId, request.carried);
          if (link?.kind !== "t3_thread") {
            throw new AppError("NOT_FOUND", "That thread isn't linked to this task");
          }
          await deps.t3.sendToThread(link, request.text, request.commandId);
          return { sent: true };
        }
      }
    },

    t3Status,

    async connectT3(raw) {
      const { value } = ConnectMachineT3Input.parse(raw);
      if (deps.hosted) {
        const name = deps.machine().name;
        throw new AppError(
          "CONFLICT",
          `${name} runs tasks inside ${BRAND.name} there, which shares its T3 Code connection: connect T3 Code in ${BRAND.name}'s Settings on ${name}.`,
        );
      }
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
      const task = taskFor(request.taskId, request.carried);
      const s = deps.services();
      const { start } = request;
      if (start && !request.tmux) throw new AppError("VALIDATION", "A session started here needs its tmux session");
      // Checked before the worktree is made, so a machine without tmux or the CLI is left as it was.
      const tmuxPath = start ? await readyToStart(request.harness) : null;
      const project = s.projects.get(task.projectId);
      const root = project.workspaceRoot;
      if (!root) throw new AppError("VALIDATION", `${project.title} has no repository on this machine`);
      let cwd = root;
      let branch: string | null = null;
      // A folder in no git repository (a project keyed by its folder here) has no worktrees: the session works in
      // the folder itself.
      if (request.workspace.mode === "new_worktree" && !isPlainFolder(root)) {
        // The board names a branch as its own checkout has it; this machine builds on origin's copy, after a fetch.
        const baseRef = request.workspace.baseRef?.replace(/^origin\//, "") ?? null;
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
          throw new AppError("VALIDATION", `Couldn't make the worktree on ${deps.machine().name}: ${messageOf(error)}`);
        }
      }
      // Linked here, on this machine's copy, so the link says where the session's files are; the board gets it
      // through the change log. A Cortex's task has no copy here: the session goes back, and Cortex links it. A CLI that
      // picks its own id links itself, as on a board.
      const session: AgentSessionRef | null = request.sessionId
        ? {
            harness: request.harness,
            sessionId: request.sessionId,
            cwd,
            machine: deps.machine(),
            ...(request.tmux ? { tmux: request.tmux } : {}),
          }
        : null;
      const linkId =
        session && !request.carried
          ? s.links.add(task.id, { agentSession: session, label: request.label }, request.actor).id
          : null;
      if (!request.sessionId && request.tmux) {
        awaiting.set(request.tmux, {
          tmux: request.tmux,
          at: now(),
          taskId: task.id,
          harness: request.harness,
          cwd,
          launch: request.launch ?? null,
        });
      }
      if (start && tmuxPath && request.tmux) {
        const argv = newSessionArgv({
          harness: request.harness,
          sessionId: request.sessionId,
          model: start.model,
          effort: start.effort,
          permissions: start.permissions,
          name: request.label,
          prompt: start.prompt,
        });
        try {
          await startDetached(detachedHost(), {
            tmux: request.tmux,
            cwd,
            tmuxPath,
            script: detachedSessionScript({
              cwd,
              argv,
              mcpUrl: deps.mcpUrl!(),
              mcpToken: deps.mcpToken?.() ?? null,
              hidden: await otherBoardsIn(request.harness, homedir(), cwd, deps.mcpUrl!()),
            }),
          });
        } catch (error) {
          // Nothing runs, so nothing is linked: the worktree stays, for a second try to find.
          if (linkId) s.links.remove(linkId, request.actor);
          awaiting.delete(request.tmux);
          throw error;
        }
        logInfo(console, "sessions", `started ${request.harness} for ${taskLabel(task)} in tmux ${request.tmux}`);
      }
      return { cwd, branch, linkId, ...(request.carried ? { session } : {}) };
    },

    async detached(raw) {
      const request = MachineDetachedSessionRequest.parse(raw);
      const host = detachedHost();
      const s = deps.services();
      if (request.op === "options") {
        const project = s.workingCopies.boardProjects().find((p) => p.boardId === request.projectId)?.project;
        const root = project?.workspaceRoot;
        if (!root) throw new AppError("CONFLICT", `That project isn't set up on ${deps.machine().name}`);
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
      taskFor(request.taskId, request.carried);
      const link = linkOf(request.taskId, request.linkId, request.carried);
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
      if (!existsSync(ref.cwd)) throw new AppError("VALIDATION", `The session's folder no longer exists: ${ref.cwd}`);
      await startDetached(host, {
        tmux,
        cwd: ref.cwd,
        tmuxPath,
        script: detachedSessionScript({
          cwd: ref.cwd,
          argv: resumeArgv(ref, "resume"),
          mcpUrl: deps.mcpUrl!(),
          mcpToken: deps.mcpToken?.() ?? null,
          hidden: await otherBoardsIn(ref.harness, homedir(), ref.cwd, deps.mcpUrl!()),
        }),
      });
      logInfo(console, "sessions", `resumed ${ref.harness} session ${ref.sessionId} in tmux ${tmux}`);
      return { state: "resumed", tmux };
    },

    terminalFor(session, opts) {
      forgetStale();
      if (session.launch) {
        // Exact: the token the board gave this terminal, for the task and CLI it opened it for, used once.
        const found = [...awaiting.values()].find((t) => t.launch === session.launch);
        if (!found || found.taskId !== session.taskId || found.harness !== session.harness) return null;
        if (!opts?.keep) awaiting.delete(found.tmux);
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

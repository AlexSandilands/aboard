import { randomBytes, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  taskNumberValue,
  taskLabel,
  AGENT_HARNESSES,
  type AgentHarness,
  BRAND,
  harnessCliSetting,
  LAUNCHABLE_HARNESSES,
  handoffModeError,
  isAbsolutePath,
  newSessionArgv,
  planningSessionLabel,
  planTasksShortPrompt,
  sessionLabel,
  startedSessionLine,
  withLaunchToken,
  StartPlanningSessionInput as StartPlanningSessionInputSchema,
  StartSessionInput as StartSessionInputSchema,
  taskWindowName,
  profileCliEffort,
  profileCliModel,
  resolveOperationChoice,
  type AgentCliStatus,
  type AppSettings,
  type CliEffort,
  cliEffortFor,
  type ModelChoice,
  type SessionAvailability,
  type SessionLaunchOptions,
  type SessionPermissions,
  type StartPlanningSessionInput,
  type StartSessionInput,
  type StartSessionResult,
  type TaskBranch,
  type TaskSummary,
  withAttachedImages,
  linkBranches,
  type T3LaunchOptions,
  remoteRepo,
  type BoardRef,
  withBoardNote,
  tmuxAttachCommand,
  onBoardServer,
  RUN_MCP_NAME,
} from "@repo/contracts";
import { createWorktree, defaultBranchOf } from "../sail/worktrees.ts";
import { AppError } from "../errors.ts";
import { tasksToPlan } from "../services/planning.ts";
import type { Services } from "../services/types.ts";
import type { RunGit } from "./backup.ts";
import { resolveExecutable } from "./claudeCli.ts";
import type { RemoteWork } from "./fleet/remoteWork.ts";
import { spawnSsh, type SpawnSsh } from "./fleet/ssh.ts";
import {
  noSshRoute,
  remotePreflight,
  remoteSessionArgv,
  remoteSessionScript,
  REMOTE_SCRIPT_MAX,
  runnerPortOf,
  sshRouteOf,
  tmuxSessionName,
  type SshRoute,
} from "./remoteTerminal.ts";
import { findWorktree, taskBranches, worktreesOf } from "./taskBranches.ts";
import { messageOf } from "./util.ts";
import {
  copyCommand,
  displayLaunch,
  fitsCommandLine,
  nameArgument,
  resolveTerminal,
  textArgument,
  type LaunchSpec,
  type ResolvedTerminal,
  type SpawnTerminal,
  type TerminalHost,
} from "./terminal.ts";
import type { Logger } from "./util.ts";

// Starting a new Claude Code, Codex, Copilot CLI or Antigravity session on a task: the CLI opens in a terminal with the
// hand-off prompt as its first message, in a new worktree or the project's checkout, and the board links the session
// straight away. Codex and Antigravity pick their own session id, so their sessions are told to link themselves. See
// docs/features/agent-sessions.md and ADR 0009.

/** The new worktrees' branches: `<brand>/<task#>-<id>`, apart from Sail's. */
const SESSION_BRANCH_PREFIX = `${BRAND.id}/`;

export interface SessionLaunchIntegration {
  /**
   * What the launch dialog offers for a task: CLIs, branches, the tier's models. `choice` is a custom hand-off's model,
   * which the models then follow instead of the task's own.
   */
  /** `moveTo`: the machine (or `here`) the window's strip picked for a session that writes code on a started task. */
  options(taskId: string, choice?: ModelChoice, moveTo?: string): Promise<SessionLaunchOptions>;
  /** The task's own branches and their worktrees, for the T3 dialog's picker (the session dialog's options carry them). */
  taskBranches(taskId: string): Promise<TaskBranch[]>;
  /**
   * Makes the worktree when asked, opens the CLI in a terminal and links the session (unless the CLI picks its own
   * session id: then the session links itself). A terminal that won't start isn't an error: the result carries the
   * command to run by hand.
   */
  start(taskId: string, input: StartSessionInput, actor: string): Promise<StartSessionResult>;
  /**
   * Throws what `start` would refuse of this input on `machine` before reaching it: the input itself, the mode for the
   * task, and what a session there can't take. Checked before a task is handed over for the session (launchOn.ts).
   */
  checkOnMachine(taskId: string, input: StartSessionInput, machine: { name: string }): void;
  /**
   * Throws what `start` would refuse here before it makes anything (the CLI, the terminal, the folder, the images): a
   * task moved here for the session (#234) is checked before it is pulled back from its machine.
   */
  checkHere(taskId: string, input: StartSessionInput): void;
  /** The same for a session that plans several of a project's tasks: in the project's checkout, linked to each. */
  startPlanning(projectId: string, input: StartPlanningSessionInput, actor: string): Promise<StartSessionResult>;
}

type SessionServices = Pick<Services, "tasks" | "projects" | "links" | "settings" | "attachments" | "fleet">;

/** An image pasted into the launch dialog, where the CLI can open it. */
type LaunchImage = { filename: string; path: string };

/** The CLI a harness runs: the path set in Settings, else its name on PATH. */
const configuredCli = (settings: AppSettings, harness: AgentHarness): string =>
  harnessCliSetting(settings, harness) ?? AGENT_HARNESSES[harness].cli;

/**
 * The first message when the prompt can't go on the command line: a pointer to the task, made from the stored task
 * alone, which every shell can take (no `%`, and textArgument handles the rest).
 */
export function shortPrompt(
  mode: StartSessionInput["mode"],
  task: { id: string; number: number },
  harness: AgentHarness,
  platform: NodeJS.Platform,
  /** The pull request's branch, for a fix. */
  branch?: string,
  /** Pasted images, pointed at after the text: the full prompt, which also has them, is only on the clipboard. */
  images: readonly LaunchImage[] = [],
  /** The launch token of a terminal on a machine, for a session that links itself (LaunchToken). */
  launch?: string,
  /** What the CLI calls the board's MCP server: the user's own name for it here, RUN_MCP_NAME on a machine. */
  mcpName: string = RUN_MCP_NAME,
): string {
  const on = onBoardServer(mcpName);
  const verb =
    mode === "plan"
      ? "Let's plan"
      : mode === "orchestrate"
        ? "Let's run the epic"
        : mode === "followup"
          ? "Let's follow up on"
          : "Let's work on";
  // An epic's steps, and what a follow-up may and may not do, live only in their prompts, which get_task doesn't carry.
  const first =
    mode === "orchestrate" || mode === "followup"
      ? `call get_handoff_prompt(task: "${task.id}", mode: "${mode}") ${on} first and follow it.`
      : `call get_task("${task.id}") ${on} first.`;
  const text =
    (mode === "fix"
      ? `Let's fix the pull request on branch ${branch ?? "(see the task)"} of ${taskLabel(task)}`
      : `${verb} ${taskLabel(task)}`) +
    ` from the ${BRAND.id} task board: ${first} ` +
    startedSessionLine(
      harness,
      sessionLabel(mode, taskNumberValue(task)),
      mode === "orchestrate" ? "the epic" : "the task",
      launch,
    ) +
    (mode === "fix"
      ? ` Fix its failing checks, merge conflicts or requested changes, and push to that branch. Never force-push, never push to the default branch and never merge.`
      : "");
  return fitShort(withAttachedImages(text, images), platform);
}

/**
 * The first message of a custom hand-off's session when its prompt can't go on the command line. The mode's pointer
 * would tell the agent to work on the task, which isn't what the hand-off asks (it may say "review only", or "run the
 * sandbox"), so this one names the hand-off and has the agent read the task and wait for the prompt to be pasted. The
 * label is the user's own text, so it goes in as this command line can carry it.
 */
export function handoffShortPrompt(
  label: string,
  task: { id: string; number: number },
  harness: AgentHarness,
  platform: NodeJS.Platform,
  images: readonly LaunchImage[] = [],
  launch?: string,
  mcpName: string = RUN_MCP_NAME,
): string {
  const name = nameArgument(label, platform);
  const text =
    `This session is for the hand-off "${name}" on ${taskLabel(task)} from the ${BRAND.id} task board: call ` +
    `get_task("${task.id}") ${onBoardServer(mcpName)} to read the task, then wait. What to do is in a prompt I ` +
    "will paste next; until it arrives don't start on the task, change any file or move it on the board. " +
    startedSessionLine(harness, name, "the task", launch);
  return fitShort(withAttachedImages(text, images), platform);
}

/** A short prompt as this command line takes it. */
function fitShort(text: string, platform: NodeJS.Platform): string {
  const fitted = textArgument(text, platform);
  if ("error" in fitted) throw new Error(`The short prompt can't go on a command line: ${fitted.error}`);
  return fitted.value;
}

/**
 * The head branches of the task's open or draft pull requests in this repository: the ones a fix may push to. A PR in
 * another repository than `origin`'s (when that can be told) has its own branches, whatever they are called here.
 */
const prBranches = (task: TaskSummary, origin: { host: string; repo: string } | null): string[] =>
  task.links.flatMap((link) =>
    link.kind === "pr" &&
    (link.snapshot?.state === "open" || link.snapshot?.state === "draft") &&
    !link.snapshot.isCrossRepository &&
    link.snapshot.headRef &&
    (!origin ||
      (link.ref && link.ref.host.toLowerCase() === origin.host && link.ref.repo.toLowerCase() === origin.repo))
      ? [link.snapshot.headRef]
      : [],
  );

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Local branches, then origin's (without origin/HEAD), and the default branch. Empty when the folder isn't a
 * repository. The three git calls run side by side: one after another they made the dialog wait most of a second.
 */
export async function readBranches(
  runGit: RunGit,
  root: string,
): Promise<{ isRepo: boolean; branches: string[]; defaultBranch: string | null }> {
  const [top, refs, defaultBranch] = await Promise.all([
    runGit(["rev-parse", "--show-toplevel"], root).catch(() => null),
    runGit(["for-each-ref", "--format=%(refname:short)", "refs/heads", "refs/remotes/origin"], root).catch(() => null),
    defaultBranchOf(runGit, root).catch(() => null),
  ]);
  if (top?.code !== 0) return { isRepo: false, branches: [], defaultBranch: null };
  const names = refs?.code === 0 ? refs.stdout.split("\n").map((l) => l.trim()) : [];
  return {
    isRepo: true,
    branches: names.filter((n) => n && n !== "origin" && n !== "origin/HEAD"),
    defaultBranch,
  };
}

/** The ref a new worktree starts from by default: origin's copy of the default branch first, as Sail's do. */
export function defaultBaseRefOf(branches: readonly string[], defaultBranch: string | null): string | null {
  return (
    (defaultBranch &&
      (branches.find((b) => b === `origin/${defaultBranch}`) ?? branches.find((b) => b === defaultBranch))) ??
    branches[0] ??
    null
  );
}

/** The effort a launch asked for, when the harness's CLI takes it. Refused otherwise: it would only fail in the terminal. */
function launchEffort(harness: AgentHarness, effort: CliEffort | null | undefined): CliEffort | null {
  if (!effort) return null;
  const level = cliEffortFor(harness, effort);
  if (!level) throw new AppError("VALIDATION", `${AGENT_HARNESSES[harness].label} has no effort ${effort}`);
  return level;
}

export function createSessionLaunch(deps: {
  services: () => SessionServices;
  host: () => TerminalHost;
  spawn: SpawnTerminal;
  runGit: RunGit;
  /** Where the board keeps worktrees; sessions' go in its `sessions` folder. */
  worktreesDir: string;
  /** The board, where a session here reaches several (withBoardNote). */
  boardRef?: () => BoardRef | null;
  /** Refreshes a new session link's status, so the card shows it without waiting for the poll. */
  linked?: (linkId: string) => void;
  /** The machine holding a task, which makes a session's folder and link there; a board's only. */
  remote?: () => Pick<RemoteWork, "holder" | "prepareSession" | "can" | "sessionOptions">;
  /**
   * A board with no terminal (a cloud board): the machine with the task starts its session by itself, detached in
   * tmux, and the launch dialog's folder, branches and CLIs are that machine's (fleet/detachedSessions.ts).
   */
  detached?: boolean;
  /**
   * The machine a session on a task it doesn't hold would be handed to first (ADR 0020, machines/launchOn.ts): its
   * options are that machine's, as for a held task. The start goes through the hand-over, wrapped by the caller.
   */
  launchTarget?: (taskId: string, moveTo?: string | null) => { id: string; name: string } | null;
  /** Whether a session that writes code started with `moveTo` moves the task (machines/launchOn.ts `move`, #234). */
  moves?: (taskId: string, moveTo: string) => boolean;
  /** Runs `ssh` to ask a machine whether a session can open there. */
  spawnSsh?: SpawnSsh;
  /** Whether a CLI session can open on a machine, from its last checks; a session is offered unless it can't. */
  sessionAvailability?: (machineId: string, harness: AgentHarness) => SessionAvailability;
  log?: Logger;
}): SessionLaunchIntegration {
  const log = deps.log ?? console;

  const cliStatus = (settings: AppSettings, harness: AgentHarness, h: TerminalHost): AgentCliStatus => {
    const path = resolveExecutable(configuredCli(settings, harness), h.env, h.platform);
    return { harness, available: path !== null, path };
  };

  /** A CLI on the machine that holds the task: offered unless the machine's checks found it can't open there. */
  const heldCliStatus = (machineId: string, harness: AgentHarness): AgentCliStatus => {
    const found = deps.sessionAvailability?.(machineId, harness);
    return found?.state === "unavailable"
      ? { harness, available: false, path: null, reason: found.reason }
      : { harness, available: true, path: null };
  };

  const terminal = (settings: AppSettings, h: TerminalHost): ResolvedTerminal | { error: string } => {
    try {
      return resolveTerminal(settings.terminal, h, settings.terminalOpenIn);
    } catch (error) {
      return { error: messageOf(error) };
    }
  };

  /** The folder a project lives in, which every launch starts from, or null when it has none on this machine. */
  const projectRoot = (projectId: string): string | null => {
    const root = deps.services().projects.get(projectId).workspaceRoot;
    return root && isAbsolutePath(root) && isDirectory(root) ? root : null;
  };

  /** The task and the folder its project lives in. */
  const subject = (taskId: string) => {
    const task = deps.services().tasks.summary(taskId);
    return { task, root: projectRoot(task.projectId) };
  };

  const branchesOf = (root: string) => readBranches(deps.runGit, root);

  /**
   * The harness's CLI and a terminal to open it in, or why a session can't start. For a session on a machine the CLI
   * is the machine's, found on its PATH there: neither the path set here nor this machine's install says anything.
   */
  const prepare = (harnessId: AgentHarness, onMachine = false) => {
    const settings = deps.services().settings.get();
    const h = deps.host();
    const cli = cliStatus(settings, harnessId, h);
    if (!cli.available && !onMachine) {
      throw new AppError(
        "VALIDATION",
        `${AGENT_HARNESSES[harnessId].label} isn't installed: set its path in Settings → Integrations`,
      );
    }

    // The configured path when one is set; the bare name otherwise, so the terminal's own PATH finds it.
    const exe = onMachine ? AGENT_HARNESSES[harnessId].cli : configuredCli(settings, harnessId);
    // Checked before any worktree is made, so a terminal that can't run leaves nothing behind.
    const resolved = terminal(settings, h);
    if (!("launch" in resolved)) throw new AppError("VALIDATION", `No terminal to open: ${resolved.error}`);
    // cmd reads a quoted first word as the whole line's quotes and strips them, breaking the rest.
    if (resolved.shell === "cmd" && /\s/.test(exe)) {
      throw new AppError("VALIDATION", `Command Prompt can't start a CLI whose path has spaces (${exe})`);
    }
    return { harness: harnessId, h, exe, resolved };
  };

  /** Opens the CLI in a terminal and links the session to each of `taskIds`. */
  const launch = async (
    { harness, h, exe, resolved }: ReturnType<typeof prepare>,
    session: {
      /** Null for a CLI that picks its own (Codex): the board can't link that session, which links itself. */
      sessionId: string | null;
      model: string | null;
      effort: CliEffort | null;
      permissions: SessionPermissions;
      prompt: string;
      cwd: string;
      branch: string | null;
      label: string;
      /** The task whose named window the session opens in. */
      windowTask: number | string;
      /** A pointer to the work that any command line takes, for when the prompt doesn't fit. */
      short: (platform: NodeJS.Platform) => string;
      taskIds: readonly string[];
      actor: string;
      /**
       * A session on a connected machine: the terminal here runs ssh and tmux there, and the machine has already
       * linked the session (`linkId`), since the task is its to change.
       */
      remote?: { route: SshRoute; tmuxName: string; mcpUrl: string; linkId: string | null };
    },
  ): Promise<StartSessionResult> => {
    const { sessionId, cwd, label, remote } = session;
    /** The command the terminal runs, and the folder it opens in here. */
    const there = (argv: string[]): { argv: string[]; cwd: string } =>
      remote
        ? {
            argv: remoteSessionArgv(
              remote.route,
              remoteSessionScript({ cwd, argv, tmuxName: remote.tmuxName, mcpUrl: remote.mcpUrl }),
            ),
            cwd: homedir(),
          }
        : { argv, cwd };
    const argvFor = (prompt: string) => {
      const argv = newSessionArgv({
        harness,
        sessionId,
        model: session.model,
        effort: session.effort,
        permissions: session.permissions,
        // A custom hand-off's label is the user's own text, so it is made safe for this command line.
        name: nameArgument(label, h.platform),
        prompt,
      });
      return [exe, ...argv.slice(1)];
    };
    const window = resolved.focus ? taskWindowName(session.windowTask) : undefined;

    // The prompt as it can go on this command line, else a short one built from the task alone (the web app copies
    // the full prompt to the clipboard instead).
    const board = remote ? null : (deps.boardRef?.() ?? null);
    // The name is the user's own text, so it is made safe for this command line; the id is what the agent passes.
    const noted = (prompt: string) =>
      withBoardNote(prompt, board && { id: board.id, name: nameArgument(board.name, h.platform) });
    const fitted = textArgument(noted(session.prompt), h.platform);
    const short = () => fitShort(noted(session.short(h.platform)), h.platform);
    let shortReason = "error" in fitted ? `The prompt couldn't go on the command line: ${fitted.error}.` : null;
    let argv = argvFor("value" in fitted ? fitted.value : short());
    let spec: LaunchSpec | null = null;
    let launchError: string | null = null;
    const open = (cliArgv: string[]) => {
      const run = there(cliArgv);
      return resolved.launch(run.argv, run.cwd, window ? { window } : {});
    };
    /** Why the prompt's command doesn't fit where it runs, if it doesn't: tmux on a machine takes far less than here. */
    const tooLong = (built: LaunchSpec): string | null =>
      !fitsCommandLine(built, h.platform)
        ? "The prompt is too long for the command line."
        : remote &&
            remoteSessionScript({ cwd, argv, tmuxName: remote.tmuxName, mcpUrl: remote.mcpUrl }).length >
              REMOTE_SCRIPT_MAX
          ? "The prompt is too long for tmux on the machine."
          : null;
    try {
      spec = open(argv);
      const longReason = shortReason ? null : tooLong(spec);
      if (longReason) {
        shortReason = longReason;
        argv = argvFor(short());
        spec = open(argv);
      }
    } catch (error) {
      // A folder this terminal can't be given safely: the command can still be run by hand.
      spec = null;
      launchError = messageOf(error);
    }
    const pasted = there(argv);
    const result = {
      command: copyCommand(resolved.shell, pasted.argv, pasted.cwd),
      cwd,
      branch: session.branch,
      shortPrompt: shortReason ? argv.at(-1)! : null,
      shortReason,
    };
    // Linked whether or not the terminal starts: the prompt tells the agent the board linked it, and the command
    // to run by hand carries the same session id. Only a launched session has a window to bring back.
    const link = (opened: boolean): string | null => {
      if (remote) return remote.linkId;
      if (!sessionId) return null;
      const ids = session.taskIds.map((taskId) => {
        const added = deps
          .services()
          .links.add(
            taskId,
            { agentSession: { harness, sessionId, cwd }, label },
            session.actor,
            opened && window ? { window } : {},
          );
        deps.linked?.(added.id);
        return added.id;
      });
      return ids[0]!;
    };
    if (!spec) return { ...result, launched: false, error: launchError, linkId: link(false) };

    try {
      await deps.spawn(spec);
    } catch (error) {
      log.warn(`[sessions] couldn't start ${displayLaunch(spec, h.platform)}: ${messageOf(error)}`);
      return {
        ...result,
        launched: false,
        error: `Couldn't start ${resolved.label}: ${messageOf(error)}`,
        linkId: link(false),
      };
    }
    return { ...result, launched: true, error: null, linkId: link(true) };
  };

  /**
   * A session for a task a connected machine holds: asked of the machine first (ssh, tmux, the CLI), so a machine it
   * can't open on makes no worktree, then the machine makes the folder and links the session, then the terminal here
   * opens it over ssh. Images aren't sent: the CLI there couldn't open a path of this machine's.
   */
  /**
   * The workspace of a session on a machine, refusing what one there can't take: images, and a workspace other than a
   * new worktree or its checkout.
   */
  const machineWorkspace = (task: TaskSummary, input: StartSessionInput, machine: { name: string }) => {
    if (input.attachmentIds?.length) {
      throw new AppError(
        "VALIDATION",
        `Images can't go with a session on ${machine.name} yet. Start it without them, or start a T3 Code thread there.`,
      );
    }
    const { workspace } = input;
    if (workspace.mode !== "new_worktree" && workspace.mode !== "current") {
      throw new AppError(
        "VALIDATION",
        `${taskLabel(task)} runs on ${machine.name}: a session there starts in a new worktree or in its checkout of the project.`,
      );
    }
    return workspace;
  };

  /** The input, checked as `start` does before it looks at where the task is. */
  const checkInput = (taskId: string, rawInput: unknown) => {
    const input = StartSessionInputSchema.parse(rawInput);
    const { task, root } = subject(taskId);
    // An epic's session orchestrates its tasks; a task's does its own work.
    const modeError = handoffModeError(task, input.mode === "fix" ? "work" : input.mode);
    if (modeError) throw new AppError("VALIDATION", modeError);
    return { input, task, root };
  };

  const startOnMachine = async (
    task: TaskSummary,
    input: StartSessionInput,
    machine: { id: string; name: string },
    actor: string,
  ): Promise<StartSessionResult> => {
    const record = deps.services().fleet.get(machine.id);
    const route = sshRouteOf(record.routes);
    if (!route) throw noSshRoute(machine);
    const workspace = machineWorkspace(task, input, machine);
    const ready = prepare(input.harness, true);
    const effort = launchEffort(input.harness, input.effort);
    const runId = randomUUID();
    const sessionId = AGENT_HARNESSES[input.harness].presetSessionId ? runId : null;
    const tmuxName = tmuxSessionName(runId);
    // A session that links itself is told a token for its link call, which the machine finds this terminal by; a
    // machine from before launch tokens guesses it by the CLI and the folder instead.
    const launchToken =
      sessionId === null && deps.remote!().can(machine.id, "launchTokens") === true
        ? randomBytes(9).toString("hex")
        : undefined;
    await remotePreflight(deps.spawnSsh ?? spawnSsh, machine, route, {
      harness: input.harness,
      exe: ready.exe,
      tmuxName,
    });
    const label = input.label ?? sessionLabel(input.mode, taskNumberValue(task));
    const prepared = await deps.remote!().prepareSession(task.id, {
      taskId: task.id,
      harness: input.harness,
      sessionId,
      label,
      tmux: tmuxName,
      ...(launchToken ? { launch: launchToken } : {}),
      workspace:
        workspace.mode === "new_worktree" ? { mode: "new_worktree", baseRef: workspace.baseRef } : { mode: "current" },
      actor,
    })!;
    return launch(ready, {
      sessionId,
      model: input.model,
      effort,
      permissions: input.permissions ?? "default",
      prompt: launchToken ? withLaunchToken(input.prompt, input.harness, launchToken) : input.prompt,
      cwd: prepared.cwd,
      branch: prepared.branch,
      label,
      windowTask: taskNumberValue(task),
      short: (platform) =>
        input.label
          ? handoffShortPrompt(input.label, task, input.harness, platform, [], launchToken)
          : shortPrompt(input.mode, task, input.harness, platform, undefined, [], launchToken),
      taskIds: [task.id],
      actor,
      remote: {
        route,
        tmuxName,
        mcpUrl: `http://127.0.0.1:${runnerPortOf(record.routes)}/mcp`,
        linkId: prepared.linkId,
      },
    });
  };

  /**
   * A session for a task a connected machine holds, on a board with no terminal: the machine makes the folder, links
   * the session and starts the CLI by itself in a detached tmux session, which the user attaches to there.
   */
  const startDetachedOnMachine = async (
    task: TaskSummary,
    input: StartSessionInput,
    machine: { id: string; name: string },
    actor: string,
  ): Promise<StartSessionResult> => {
    const workspace = machineWorkspace(task, input, machine);
    const effort = launchEffort(input.harness, input.effort);
    const runId = randomUUID();
    const sessionId = AGENT_HARNESSES[input.harness].presetSessionId ? runId : null;
    const tmuxName = tmuxSessionName(runId);
    // Every machine that starts sessions by itself takes launch tokens.
    const launchToken = sessionId === null ? randomBytes(9).toString("hex") : undefined;
    const label = input.label ?? sessionLabel(input.mode, taskNumberValue(task));
    const prepared = await deps.remote!().prepareSession(task.id, {
      taskId: task.id,
      harness: input.harness,
      sessionId,
      label,
      tmux: tmuxName,
      ...(launchToken ? { launch: launchToken } : {}),
      workspace:
        workspace.mode === "new_worktree" ? { mode: "new_worktree", baseRef: workspace.baseRef } : { mode: "current" },
      actor,
      start: {
        model: input.model,
        effort,
        permissions: input.permissions ?? "default",
        prompt: launchToken ? withLaunchToken(input.prompt, input.harness, launchToken) : input.prompt,
      },
    })!;
    return {
      launched: true,
      command: tmuxAttachCommand(tmuxName),
      error: null,
      cwd: prepared.cwd,
      branch: prepared.branch,
      shortPrompt: null,
      shortReason: null,
      linkId: prepared.linkId,
      detached: { machine: machine.name, tmux: tmuxName },
    };
  };

  /** The dialog's folder, branches and CLIs as the machine has them, for a board with no terminal. */
  const optionsThere = async (machine: { id: string; name: string }, projectId: string) => {
    try {
      return await deps.remote!().sessionOptions(machine, projectId);
    } catch (error) {
      const reason = messageOf(error);
      return {
        workspaceRoot: null,
        isRepo: false,
        branches: [],
        defaultBaseRef: null,
        clis: LAUNCHABLE_HARNESSES.map((harness) => ({ harness, available: false, path: null, reason })),
      };
    }
  };

  return {
    async options(taskId, choice, moveTo) {
      const { task, root } = subject(taskId);
      const settings = deps.services().settings.get();
      const h = deps.host();
      const [{ isRepo, branches, defaultBranch }, worktrees] = await Promise.all([
        root ? branchesOf(root) : { isRepo: false, branches: [], defaultBranch: null },
        root ? worktreesOf(deps.runGit, root) : [],
      ]);
      // Origin's copy first, as Sail's worktrees start from it: a local default branch can be behind.
      const defaultBaseRef = defaultBaseRefOf(branches, defaultBranch);
      const tier = task.suggestedModel?.tier ?? null;
      const model = resolveOperationChoice("launch", { task, automation: choice ? [choice] : [] }, settings);
      // A task with nothing chosen and no tier (the light fallback) keeps each CLI's default, as it always has.
      const profile = model.source === "fallback" ? null : model.profile;
      // A model typed for one provider fills in that CLI only.
      const typed = (harness: AgentHarness) => (model.explicit?.provider === harness ? model.explicit : null);
      const cliModel = (harness: AgentHarness) => typed(harness)?.model ?? profileCliModel(profile, harness);
      const cliEffort = (harness: AgentHarness) =>
        typed(harness) ? cliEffortFor(harness, typed(harness)?.effort) : profileCliEffort(profile, harness);
      const resolved = terminal(settings, h);
      // A task a machine holds runs its session there: the CLI is that machine's (checked before it opens), and the
      // worktrees of this machine's checkout aren't there. So does a Backlog task that is handed over when it starts.
      // A started task moved for this session (#234): where it goes, which may be here.
      const moved = moveTo !== undefined && (deps.moves?.(task.id, moveTo) ?? false);
      const holder = moved
        ? (deps.launchTarget?.(task.id, moveTo) ?? null)
        : (deps.remote?.().holder(task.id) ?? deps.launchTarget?.(task.id) ?? null);
      // Moved, the session starts from what is pushed: the branches the task's links name, from origin (which a move
      // fetches, here or there), never a worktree or local branch this machine may still have from before.
      const movedBranches = moved
        ? linkBranches(task.links, { exclude: [defaultBranch, task.integrationBranch], working: task.workingBranch })
        : null;
      const there = deps.detached && holder ? await optionsThere(holder, task.projectId) : null;
      return {
        clis: LAUNCHABLE_HARNESSES.map((harness) =>
          holder ? heldCliStatus(holder.id, harness) : cliStatus(settings, harness, h),
        ),
        workspaceRoot: root,
        isRepo,
        branches: movedBranches ? withOriginBranches(branches, movedBranches) : branches,
        defaultBaseRef,
        taskBranches:
          movedBranches ??
          (holder ? [] : await taskBranches({ task, root, defaultBranch, runGit: deps.runGit, worktrees })),
        models: {
          "claude-code": cliModel("claude-code"),
          codex: cliModel("codex"),
          "copilot-cli": cliModel("copilot-cli"),
          antigravity: cliModel("antigravity"),
        },
        efforts: {
          "claude-code": cliEffort("claude-code"),
          codex: cliEffort("codex"),
          "copilot-cli": cliEffort("copilot-cli"),
          antigravity: cliEffort("antigravity"),
        },
        tier,
        model: profile
          ? { name: profile.name, source: model.source === "label" ? "label" : "tier", label: model.label }
          : null,
        namedWindow: "launch" in resolved && resolved.focus !== undefined,
        machine: holder ? { name: holder.name } : null,
        ...(there
          ? {
              clis: there.clis,
              workspaceRoot: there.workspaceRoot,
              isRepo: there.isRepo,
              branches: movedBranches ? withOriginBranches(there.branches, movedBranches) : there.branches,
              defaultBaseRef: there.defaultBaseRef,
            }
          : {}),
      };
    },

    async taskBranches(taskId) {
      const { task, root } = subject(taskId);
      const defaultBranch = root ? await defaultBranchOf(deps.runGit, root).catch(() => null) : null;
      return taskBranches({ task, root, defaultBranch, runGit: deps.runGit });
    },

    checkOnMachine(taskId, rawInput, machine) {
      const { input, task } = checkInput(taskId, rawInput);
      machineWorkspace(task, input, machine);
    },

    checkHere(taskId, rawInput) {
      const { input, task, root } = checkInput(taskId, rawInput);
      if (!root) throw new AppError("VALIDATION", "The task's project has no folder to start a session in");
      prepare(input.harness);
      deps.services().attachments.forLaunch(input.attachmentIds ?? [], task.id);
    },

    async start(taskId, rawInput, actor) {
      const { input, task, root } = checkInput(taskId, rawInput);
      const holder = deps.remote?.().holder(task.id);
      if (holder) {
        return deps.detached
          ? startDetachedOnMachine(task, input, holder, actor)
          : startOnMachine(task, input, holder, actor);
      }
      if (!root) throw new AppError("VALIDATION", "The task's project has no folder to start a session in");
      const ready = prepare(input.harness);
      const effort = launchEffort(input.harness, input.effort);
      const imageIds = input.attachmentIds ?? [];
      // Checked before a worktree is made, so an image that is gone leaves nothing behind.
      deps.services().attachments.forLaunch(imageIds, task.id);

      // Also names the worktree, so a CLI that picks its own session id gets one all the same.
      const runId = randomUUID();
      const sessionId = AGENT_HARNESSES[input.harness].presetSessionId ? runId : null;
      let cwd = root;
      let branch: string | null = null;
      const { workspace } = input;
      if (workspace.mode === "pr_branch") {
        const originUrl = await deps.runGit(["remote", "get-url", "origin"], root).catch(() => null);
        const origin = originUrl?.code === 0 ? remoteRepo(originUrl.stdout.trim()) : null;
        if (!prBranches(task, origin).includes(workspace.branch)) {
          throw new AppError(
            "VALIDATION",
            `${taskLabel(task)} has no open pull request on ${workspace.branch}${origin ? ` in ${origin.repo}` : ""}`,
          );
        }
      }
      if (workspace.mode === "existing_worktree") {
        // Only a live worktree of this project on that branch: the path came from the browser.
        const worktree = await findWorktree(deps.runGit, root, workspace.worktreePath, workspace.branch);
        if (!worktree || !isDirectory(worktree.path)) {
          throw new AppError(
            "VALIDATION",
            `${workspace.worktreePath} isn't a worktree of this project with ${workspace.branch} checked out`,
          );
        }
        cwd = worktree.path;
        branch = worktree.branch;
      } else if (workspace.mode !== "current") {
        try {
          // A pull request's branch is on origin, and origin's copy is the one to build on; the session pushes back to it.
          const worktree = await createWorktree(deps.runGit, {
            repo: root,
            root: join(deps.worktreesDir, "sessions"),
            taskNumber: taskNumberValue(task),
            runId,
            ...(workspace.mode === "pr_branch" ? { branch: workspace.branch } : { baseRef: workspace.baseRef }),
            branchPrefix: SESSION_BRANCH_PREFIX,
          });
          cwd = worktree.path;
          branch = worktree.branch;
        } catch (error) {
          throw new AppError("VALIDATION", `Couldn't make the worktree: ${messageOf(error)}`);
        }
      }

      // Claimed before the prompt is built, so it points at where the files will stay: under the task's folder,
      // backed up and deleted with it.
      const images = imageIds.length > 0 ? deps.services().attachments.claimIds(task.id, imageIds) : [];
      return launch(ready, {
        sessionId,
        model: input.model,
        effort,
        permissions: input.permissions ?? "default",
        prompt: withAttachedImages(input.prompt, images),
        cwd,
        branch,
        label: input.label ?? sessionLabel(input.mode, taskNumberValue(task)),
        windowTask: taskNumberValue(task),
        short: (platform) =>
          input.label
            ? handoffShortPrompt(input.label, task, input.harness, platform, images, undefined, input.mcpName)
            : shortPrompt(
                input.mode,
                task,
                input.harness,
                platform,
                workspace.mode === "pr_branch" ? workspace.branch : undefined,
                images,
                undefined,
                input.mcpName,
              ),
        taskIds: [task.id],
        actor,
      });
    },

    async startPlanning(projectId, rawInput, actor) {
      const input = StartPlanningSessionInputSchema.parse(rawInput);
      // Checked before anything starts, so a list with a task that can't be planned starts nothing.
      const tasks = tasksToPlan(deps.services(), projectId, input.taskIds);
      const root = projectRoot(projectId);
      if (!root) throw new AppError("VALIDATION", "The project has no folder to start a session in");
      const ready = prepare(input.harness);
      const effort = launchEffort(input.harness, input.effort);
      // Not claimed: there is no one task to give them to, so they wait in the pending folder and are swept after a
      // day, by when the session has read them.
      const images = deps.services().attachments.forLaunch(input.attachmentIds ?? [], null);
      // Planning writes no code, so it runs in the project's own checkout.
      return launch(ready, {
        sessionId: AGENT_HARNESSES[input.harness].presetSessionId ? randomUUID() : null,
        model: input.model,
        effort,
        permissions: input.permissions ?? "default",
        prompt: withAttachedImages(input.prompt, images),
        cwd: root,
        branch: null,
        label: planningSessionLabel(tasks),
        windowTask: taskNumberValue(tasks[0]!),
        short: (platform) =>
          fitShort(withAttachedImages(planTasksShortPrompt(tasks, input.harness, input.mcpName), images), platform),
        taskIds: tasks.map((task) => task.id),
        actor,
      });
    },
  };
}

/**
 * The refs a moved session can start from, with each of the task's branches as `origin/<name>`: the destination
 * fetches origin before it makes the worktree, so a branch the machine with the code pushed is there to start from
 * even when this checkout hasn't fetched it yet (#234).
 */
export function withOriginBranches(branches: readonly string[], task: readonly TaskBranch[]): string[] {
  const extra = task.map((b) => `origin/${b.name}`).filter((ref) => !branches.includes(ref));
  return [...extra, ...branches];
}

/**
 * A moved thread's options (#234): the task's branches as its links name them, each on origin's refs so the new
 * worktree starts from what was pushed (the machine fetches first), and no worktree a machine kept from before.
 */
export function withMovedT3Branches(
  task: Pick<TaskSummary, "links" | "integrationBranch" | "workingBranch">,
  options: T3LaunchOptions,
): T3LaunchOptions {
  const branches = linkBranches(task.links, { exclude: [task.integrationBranch], working: task.workingBranch });
  const missing = branches
    .filter((b) => !options.refs.some((r) => r.isRemote && r.name === `origin/${b.name}`))
    .map((b) => ({ name: `origin/${b.name}`, isRemote: true, current: false, isDefault: false, worktreePath: null }));
  return { ...options, refs: [...missing, ...options.refs], taskBranches: branches };
}

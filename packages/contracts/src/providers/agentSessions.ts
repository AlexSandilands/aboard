import { z } from "zod";
import { OFFERED_HARNESSES } from "./providers.ts";

// An agent session is a Claude Code, Codex, Copilot CLI or Antigravity conversation linked to a task, so the board can show whether it
// is still running and reopen it in a terminal. See docs/features/agent-sessions.md.

export const AgentHarness = z.enum(["claude-code", "codex", "copilot-cli", "antigravity"]);
export type AgentHarness = z.infer<typeof AgentHarness>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A drive path (`C:\…`), a UNC path (`\\server\…`) or a POSIX path (`/…`). */
export function isAbsolutePath(value: string): boolean {
  return /^(?:[A-Za-z]:[\\/]|\\\\[^\\]|\/)/.test(value);
}

/**
 * `C:\Code\` → `C:\Code`, keeping a root (`C:\`, `/`). A trailing backslash before a closing quote reads as an
 * escaped quote to most Windows programs, which would swallow the rest of a command line.
 */
export function trimTrailingSeparators(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  if (!trimmed) return path.slice(0, 1);
  return /^[A-Za-z]:$/.test(trimmed) ? `${trimmed}${path[2]}` : trimmed;
}

/**
 * The connected machine a session or T3 thread lives on (its instance id and name), when that isn't the board's own.
 * Only a runner sets it, on what is linked there; the board then reaches the session or thread through that machine.
 */
export const LinkMachine = z.object({ id: z.string().min(1), name: z.string() });
export type LinkMachine = z.infer<typeof LinkMachine>;

export const AgentSessionRef = z.object({
  harness: AgentHarness,
  // The id goes into the resume command, so it must be exactly a UUID and nothing a shell could read more into.
  sessionId: z
    .string()
    .trim()
    .regex(UUID, "must be a UUID")
    .transform((id) => id.toLowerCase()),
  cwd: z.string().trim().min(1).refine(isAbsolutePath, "must be an absolute path").transform(trimTrailingSeparators),
  /**
   * The connected machine the session ran on (its instance id and name), when that isn't the board's own: `cwd` and the
   * harness's files are there, so that machine reads the session's status, title, usage and transcript.
   */
  machine: LinkMachine.optional(),
  /**
   * The tmux session it runs in on that machine, when the board started it there: Codex picks its own session id, so
   * the name can't be told from the id. Only a runner sets it.
   */
  tmux: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/)
    .optional(),
});
export type AgentSessionRef = z.infer<typeof AgentSessionRef>;

/**
 * Whether the session's process is alive, read from the harness's own files. busy and idle (its turn is over) are
 * Claude Code's, Codex's and Antigravity's; input (a question to answer) and approval (a tool to allow) are
 * Antigravity's alone. running: open, and not known to be in a turn or not, which is all Copilot CLI says. unknown: the
 * files weren't where or what we expected. finished and failed are only for sessions Sail ran: they come from the run,
 * not the files.
 */
export const AgentSessionStatus = z.enum([
  "busy",
  "idle",
  "input",
  "approval",
  "running",
  "not_running",
  "unknown",
  "finished",
  "failed",
]);
export type AgentSessionStatus = z.infer<typeof AgentSessionStatus>;

export const AgentSessionSnapshot = z.object({
  status: AgentSessionStatus,
  /** Running inside an app on the Agent SDK (T3 Code) rather than in a terminal. */
  inApp: z.boolean(),
  /**
   * The title Claude Code keeps for the session (a name it was given, else the one Claude wrote), for links with no
   * label of their own. Absent when none was found, or for Copilot CLI.
   */
  title: z.string().nullish(),
  /** When a Sail run's session ended (finished or failed). */
  endedAt: z.string().optional(),
  /** When a waiting session (input or approval) began to wait, so each wait notifies once. */
  lastActivityAt: z.string().optional(),
});
export type AgentSessionSnapshot = z.infer<typeof AgentSessionSnapshot>;

/** A session whose process is alive, so opening it again would run it twice. */
export const isRunningSession = (status: AgentSessionStatus | undefined): boolean =>
  status === "busy" || status === "idle" || status === "input" || status === "approval" || status === "running";

/** A running session that waits on the user: a question to answer or a tool to allow. */
export const isWaitingSession = (status: AgentSessionStatus | undefined): status is "input" | "approval" =>
  status === "input" || status === "approval";

export const ResumeMode = z.enum(["resume", "fork"]);
export type ResumeMode = z.infer<typeof ResumeMode>;

export interface HarnessInfo {
  label: string;
  /** The env var the harness puts its session id in, for agents to link their own session. */
  idEnvVar: string;
  cli: string;
  resumeArgs: (sessionId: string) => string[];
  /** Resumes into a new session that starts from this one's history; null when the harness can't. */
  forkArgs: ((sessionId: string) => string[]) | null;
  /**
   * The same fork, into a session id it is given, so whoever starts it knows the new session's id before it runs;
   * null when the harness can't be given one.
   */
  forkIntoArgs: ((sessionId: string, newId: string) => string[]) | null;
  /**
   * Whether the CLI takes a session id it is given (`--session-id`), so the board can start a session and link it
   * before it runs. Codex picks its own: a Codex session the board starts is told to link itself (selfLinkLine).
   */
  presetSessionId: boolean;
  /** Whether the board can read from the harness's own files whether a session is running (AgentSessionStatus). */
  readsStatus: boolean;
}

export const AGENT_HARNESSES: Record<AgentHarness, HarnessInfo> = {
  "claude-code": {
    label: "Claude Code",
    idEnvVar: "CLAUDE_CODE_SESSION_ID",
    cli: "claude",
    resumeArgs: (id) => ["--resume", id],
    forkArgs: (id) => ["--resume", id, "--fork-session"],
    // Claude Code takes `--session-id` with a resume only when it forks (checked on 2.1.325).
    forkIntoArgs: (id, newId) => ["--resume", id, "--fork-session", "--session-id", newId],
    presetSessionId: true,
    readsStatus: true,
  },
  codex: {
    label: "Codex",
    // Codex puts the thread's id in its tools' environment: the id `codex exec --json` reports in `thread.started`
    // (checked on codex-cli 0.166.0).
    idEnvVar: "CODEX_THREAD_ID",
    cli: "codex",
    resumeArgs: (id) => ["resume", id],
    forkArgs: null,
    forkIntoArgs: null,
    presetSessionId: false,
    // From the thread's writer lock, which a Codex process holds while it has the thread open; on Linux and
    // macOS only (agentSessions.ts).
    readsStatus: true,
  },
  "copilot-cli": {
    label: "Copilot CLI",
    idEnvVar: "COPILOT_AGENT_SESSION_ID",
    cli: "copilot",
    resumeArgs: (id) => [`--resume=${id}`],
    forkArgs: null,
    forkIntoArgs: null,
    presetSessionId: true,
    readsStatus: true,
  },
  // Antigravity's CLI. Never `antigravity`, which opens the Antigravity desktop app. agy puts the conversation's id in
  // its tools' environment, the `conversation_id` stream-json reports, and takes no id of the board's (agy 1.5.19).
  antigravity: {
    label: "Antigravity",
    idEnvVar: "ANTIGRAVITY_CONVERSATION_ID",
    cli: "agy",
    resumeArgs: (id) => ["--conversation", id],
    forkArgs: null,
    forkIntoArgs: null,
    presetSessionId: false,
    // From the conversation's presence lock, which agy holds while it runs; on Linux and macOS only (agentSessions.ts).
    readsStatus: true,
  },
};

/** Whether the board can tell a session of this harness is running, from the harness's own files. */
export const readsSessionStatus = (harness: AgentHarness): boolean => AGENT_HARNESSES[harness].readsStatus;

/**
 * The command that resumes (or forks) a session, as argv. A fork goes into `newId` when given one; pass it only when
 * the harness can (`forkIntoArgs`). Throws when the harness can't fork.
 */
export function resumeArgv(
  ref: Pick<AgentSessionRef, "harness" | "sessionId">,
  mode: ResumeMode,
  newId?: string,
): string[] {
  const harness = AGENT_HARNESSES[ref.harness];
  const fork = () => (newId ? harness.forkIntoArgs?.(ref.sessionId, newId) : harness.forkArgs?.(ref.sessionId));
  const args = mode === "fork" ? fork() : harness.resumeArgs(ref.sessionId);
  if (!args) throw new Error(`${harness.label} sessions can't be forked`);
  return [harness.cli, ...args];
}

/**
 * The harnesses the board can start a new terminal session in: every offered one. One without `presetSessionId` can't
 * be linked by the board, so its prompt tells it to link itself (selfLinkLine).
 */
export const LAUNCHABLE_HARNESSES: readonly AgentHarness[] = OFFERED_HARNESSES;

/**
 * What a session the board started is told about its link when the harness picks its own session id (Codex): the
 * board couldn't link it, so it links itself, under the label the board would have given it.
 */
export function selfLinkLine(
  harness: AgentHarness,
  label: string,
  target: "the task" | "the epic" | "every task" = "the task",
  /** The launch token of the terminal the board opened it in on a machine (LaunchToken), for the link to name it. */
  launch?: string,
): string {
  const info = AGENT_HARNESSES[harness];
  const call = target === "every task" ? "link(task, agentSession: " : "link(agentSession: ";
  return (
    `The board started this ${info.label} session but couldn't link it, as ${info.label} picks its own session id: ` +
    `link it to ${target} yourself first with ${call}{harness: "${harness}", sessionId: $${info.idEnvVar}, ` +
    `cwd: your working directory}, label: "${label}"${launch ? `, launch: "${launch}"` : ""}), so it can be ` +
    "reopened from the board."
  );
}

/** What a session the board started is told about its link: linked already, or to link itself (selfLinkLine). */
export function startedSessionLine(
  harness: AgentHarness | null,
  label: string,
  target: "the task" | "the epic" | "every task" = "the task",
  launch?: string,
): string {
  return harness && !AGENT_HARNESSES[harness].presetSessionId
    ? selfLinkLine(harness, label, target, launch)
    : `The board started this session and already linked it to ${target}; don't link it again.`;
}

/**
 * A token the board makes for a terminal it opens on a machine for a session that links itself: the session passes it
 * to `link` (`launch`), and the machine finds that terminal by it. It names no tmux session; only the board issues it.
 */
export const LaunchToken = z.string().regex(/^[a-z0-9]{8,64}$/, "A launch token the board gave");

/**
 * `prompt` with the launch token put in its self-link call (selfLinkLine), or, when it has no call the board wrote (the
 * user rewrote it), a sentence after it saying to pass the token.
 */
export function withLaunchToken(prompt: string, harness: AgentHarness, launch: string): string {
  const call = `sessionId: $${AGENT_HARNESSES[harness].idEnvVar}, cwd: your working directory}, label: "`;
  const at = prompt.indexOf(call);
  const end = at < 0 ? -1 : prompt.indexOf('")', at + call.length);
  if (end >= 0) return `${prompt.slice(0, end + 1)}, launch: "${launch}"${prompt.slice(end + 1)}`;
  return `${prompt}\n\nWhen you link this session, also pass launch: "${launch}" to link: it tells the board which terminal the session runs in.`;
}

export const canFork = (harness: AgentHarness): boolean => AGENT_HARNESSES[harness].forkArgs !== null;

/** The synthetic URL an agent_session link is stored under: one link per harness and session. */
export const agentSessionUrl = (ref: Pick<AgentSessionRef, "harness" | "sessionId">): string =>
  `agent-session://${ref.harness}/${ref.sessionId.toLowerCase()}`;

// ── Terminal ─────────────────────────────────────────────────────────────

/**
 * Where "Open in terminal" runs the command. auto picks Windows Terminal's default profile on Windows, Terminal on
 * macOS and the system terminal on Linux. A custom template is one command line with {cwd} and {command} in it.
 */
export const TerminalSetting = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("auto") }),
  /** A Windows Terminal profile by guid. */
  z.object({ kind: z.literal("windows-terminal"), profile: z.string().trim().min(1) }),
  z.object({ kind: z.literal("cmd") }),
  z.object({ kind: z.literal("powershell") }),
  z.object({
    kind: z.literal("custom"),
    template: z
      .string()
      .trim()
      .min(1)
      .refine((t) => t.includes("{command}"), "must contain {command}"),
  }),
]);
export type TerminalSetting = z.infer<typeof TerminalSetting>;

/**
 * Whether Windows Terminal opens a session as a tab of its most recently used window or in a window of its own.
 * Other terminals (cmd, PowerShell, macOS, Linux, custom commands) always do what their command says.
 */
export const TerminalOpenIn = z.enum(["tab", "window"]);
export type TerminalOpenIn = z.infer<typeof TerminalOpenIn>;

/** The shell a session is started in; it decides how the command is quoted and kept open. */
export const TerminalShell = z.enum(["bash", "cmd", "powershell", "pwsh", "sh"]);
export type TerminalShell = z.infer<typeof TerminalShell>;

export const WindowsTerminalProfile = z.object({
  guid: z.string(),
  name: z.string(),
  /** Null when the profile runs something we can't start a command in (WSL, Azure Cloud Shell); cmd is used. */
  shell: TerminalShell.nullable(),
});
export type WindowsTerminalProfile = z.infer<typeof WindowsTerminalProfile>;

/** `GET /api/terminal`: what auto resolves to here, the choices, and what the setting would run. */
export const TerminalInfo = z.object({
  platform: z.string(),
  /** A description of what auto picks, e.g. "Windows Terminal (Git Bash)". */
  autoLabel: z.string(),
  /** Windows Terminal's profiles, default first; empty when it isn't installed or this isn't Windows. */
  profiles: z.array(WindowsTerminalProfile),
  defaultProfile: z.string().nullable(),
  /** The command line the current setting runs for an example session. Null when it can't run here. */
  preview: z.string().nullable(),
  /** Why the current setting can't run here. */
  error: z.string().nullable(),
});
export type TerminalInfo = z.infer<typeof TerminalInfo>;

export const ResumeSessionInput = z.object({
  mode: ResumeMode.default("resume"),
  /** Open it even though the session is running. */
  force: z.boolean().default(false),
});
export type ResumeSessionInput = z.input<typeof ResumeSessionInput>;

/** What the copy action puts on the clipboard: change to the session's folder, then resume it. */
export const ResumeCommand = z.object({ command: z.string(), cwd: z.string() });
export type ResumeCommand = z.infer<typeof ResumeCommand>;

/** A launch that failed still returns the command, so it can be copied and run by hand. */
export const ResumeResult = z.object({
  launched: z.boolean(),
  /** A running session the board started was brought to the front in its window instead of opened again. */
  focused: z.boolean().optional(),
  command: z.string(),
  error: z.string().nullable(),
  /**
   * A session a connected machine runs by itself for a cloud board: still running there, or resumed there (`command`
   * then attaches to it). Absent for one opened in a terminal of the board's.
   */
  detached: z.object({ machine: z.string(), tmux: z.string(), state: z.enum(["running", "resumed"]) }).nullish(),
});
export type ResumeResult = z.infer<typeof ResumeResult>;

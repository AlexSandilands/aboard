import { z } from "zod";
import { AGENT_HARNESSES, AgentHarness } from "../providers/agentSessions.ts";
import { defineMachineOperation } from "./machineOperations.ts";
import type { MachineFix, MachineOs, PackageManager } from "./fleet.ts";

// Fixing what a machine is missing (docs/features/fleet.md#fixing-from-the-board): the one table of fix
// commands the card shows, and which of them the board may have the machine run. The board names a fix by its id,
// never a command; the runner looks the id up here with its own OS and runs only what `fixPlan` allows.

// ── Fix commands ─────────────────────────────────────────────────────────

/** What a fix command can install: a package, or a CLI harness. */
export type InstallTool = "tmux" | "gh" | "git" | AgentHarness;

/** Each tool's package name, where a package manager calls it something else. */
const PACKAGE_NAMES: Record<"tmux" | "gh" | "git", Partial<Record<PackageManager, string>>> = {
  tmux: {},
  gh: { pacman: "github-cli", apk: "github-cli" },
  git: {},
};

/** Each package manager's install, as argv. All but Homebrew need sudo. */
const INSTALLS: Record<PackageManager, (pkg: string) => string[]> = {
  pacman: (pkg) => ["sudo", "pacman", "-S", pkg],
  apt: (pkg) => ["sudo", "apt", "install", pkg],
  dnf: (pkg) => ["sudo", "dnf", "install", pkg],
  zypper: (pkg) => ["sudo", "zypper", "install", pkg],
  apk: (pkg) => ["sudo", "apk", "add", pkg],
  brew: (pkg) => ["brew", "install", pkg],
};

/**
 * Each CLI's npm package: no package manager carries them all, and npm installs them the same everywhere. Null for a
 * CLI npm doesn't carry, which INSTALL_SCRIPTS covers.
 */
const CLI_PACKAGES: Record<AgentHarness, string | null> = {
  "claude-code": "@anthropic-ai/claude-code",
  codex: "@openai/codex",
  "copilot-cli": "@github/copilot",
  antigravity: null,
};

/**
 * The vendor's own documented install line, for a CLI npm doesn't carry. Antigravity's agy: Google's installer from
 * antigravity.google/download, which puts it in ~/.local/bin without sudo or a prompt (on Arch, the AUR's
 * `antigravity-cli` has it too). It is for macOS and Linux; Windows has its own, which the board doesn't run.
 */
export const INSTALL_SCRIPTS: Partial<Record<AgentHarness, string>> = {
  antigravity: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
};

const isHarness = (tool: InstallTool): tool is AgentHarness => AgentHarness.safeParse(tool).success;

/** What installs `tool`: argv to run, and the command as the user would type it. */
interface InstallCommand {
  argv: string[];
  command: string;
}

function installCommand(tool: InstallTool, os: MachineOs | null): InstallCommand | null {
  const plain = (argv: string[]): InstallCommand => ({ argv, command: argv.join(" ") });
  if (isHarness(tool)) {
    const pkg = CLI_PACKAGES[tool];
    if (pkg) return plain(["npm", "install", "-g", pkg]);
    const script = INSTALL_SCRIPTS[tool];
    if (!script || os?.id === "windows") return null;
    // pipefail, so a download that fails fails the fix, rather than bash reading nothing and exiting 0.
    return { argv: ["bash", "-o", "pipefail", "-c", script], command: script };
  }
  const pm = os?.packageManager;
  if (!pm) return null;
  return plain(INSTALLS[pm](PACKAGE_NAMES[tool][pm] ?? tool));
}

/**
 * The command that installs `tool` on a machine with `os`, or null when its package manager isn't known. The user
 * runs it, or the board has the machine run it where `fixPlan` allows.
 */
export function installFix(tool: InstallTool, os: MachineOs | null): MachineFix | null {
  const install = installCommand(tool, os);
  return install ? { command: install.command, where: "machine" } : null;
}

// ── Fixes the board can ask for ──────────────────────────────────────────

/**
 * A fix the board can name: installing a tool, `gh auth setup-git` (git pushing with gh's login), or repairing T3
 * Code's Antigravity skill links. Logins that open a browser or ask for a password (`claude`, `codex login`,
 * `gh auth login`) have none: only the user can do them.
 */
export const MachineFixId = z.enum([
  "install-tmux",
  "install-gh",
  "install-git",
  "install-claude-code",
  "install-codex",
  "install-copilot-cli",
  "install-antigravity",
  "gh-setup-git",
  "repair-t3-antigravity-links",
]);
export type MachineFixId = z.infer<typeof MachineFixId>;

/**
 * Deleting the stray files where T3 Code links Antigravity's skill folders
 * (docs/features/agent-sessions.md#antigravity-in-t3-code). The runner does it in its own code, so it is the one fix
 * that is no shell command: it runs as `T3_LINKS_REPAIR_OPERATION`, on any OS.
 */
export const T3_LINKS_FIX = "repair-t3-antigravity-links" satisfies MachineFixId;

/** A fix that runs a command: every fix but the runner's own repair. */
export type CommandFixId = Exclude<MachineFixId, typeof T3_LINKS_FIX>;

/** What the T3 link repair does, as the card says it. */
export const T3_LINKS_REPAIR_DOES =
  "Deletes the stray files where T3 Code links Antigravity's skills, so T3 Code links them on its next launch";

export const SETUP_GIT_COMMAND = "gh auth setup-git";

/** The fix that installs `tool`, or null when the board knows no way to (a CLI with no package or install script). */
export const installFixId = (tool: InstallTool): MachineFixId | null =>
  isHarness(tool) && CLI_PACKAGES[tool] === null && !INSTALL_SCRIPTS[tool] ? null : (`install-${tool}` as MachineFixId);

const toolOf = (fix: MachineFixId): InstallTool | null =>
  fix.startsWith("install-") ? (fix.slice("install-".length) as InstallTool) : null;

/**
 * Why the board can't run a fix there, so it stays the user's: it needs sudo, the machine's package manager isn't
 * known, or the machine runs Windows (whose shells the board doesn't run commands in).
 */
export type FixRefusal = "sudo" | "no-package-manager" | "windows";

/**
 * What a fix comes to on a machine: a command the board may have it run, one only the user may, or the runner's own
 * repair (no command at all).
 */
export type FixPlan =
  | { kind: "run"; command: string; argv: string[] }
  | { kind: "yours"; command: string | null; reason: FixRefusal }
  | { kind: "repair"; command: null; does: string };

/** Commands that become root. A fix that starts with one is the user's; the agent of a fix may run none of them. */
export const PRIVILEGE_COMMANDS = ["sudo", "su", "doas", "pkexec", "run0"] as const;
const NEEDS_SUDO: ReadonlySet<string> = new Set(PRIVILEGE_COMMANDS);

/**
 * What `fix` comes to on a machine with `os`. Both sides decide it: the board to offer Fix, and the runner, with its
 * own OS, before it runs anything. Only `run` is ever run.
 */
export function fixPlan(fix: MachineFixId, os: MachineOs | null): FixPlan {
  if (fix === T3_LINKS_FIX) return { kind: "repair", command: null, does: T3_LINKS_REPAIR_DOES };
  const tool = toolOf(fix);
  const install = tool ? installCommand(tool, os) : { argv: SETUP_GIT_COMMAND.split(" "), command: SETUP_GIT_COMMAND };
  const command = install?.command ?? null;
  if (os?.id === "windows") return { kind: "yours", command, reason: "windows" };
  if (!install) return { kind: "yours", command, reason: "no-package-manager" };
  if (NEEDS_SUDO.has(install.argv[0]!)) return { kind: "yours", command, reason: "sudo" };
  return { kind: "run", command: install.command, argv: install.argv };
}

/** How a fix reads: "Install tmux", "Set up git to push with gh's login". */
export function fixTitle(fix: MachineFixId): string {
  if (fix === T3_LINKS_FIX) return "Repair T3 Code's Antigravity skill links";
  const tool = toolOf(fix);
  if (!tool) return "Set up git to push with gh's login";
  return `Install ${isHarness(tool) ? AGENT_HARNESSES[tool].label : tool}`;
}

/** The command that shows a fix worked, run in a login shell on the machine as the card's own check runs. */
export function fixVerifyCommand(fix: CommandFixId): string {
  const tool = toolOf(fix);
  if (!tool) return "git config --global --get-all credential.https://github.com.helper";
  return `command -v ${isHarness(tool) ? AGENT_HARNESSES[tool].cli : tool}`;
}

// ── The operations ───────────────────────────────────────────────────────

/** Runs a fix's allow-listed command, machine-wide, then has the runner check again. */
export const FIX_COMMAND_OPERATION = defineMachineOperation({
  id: "fix-command",
  scopes: ["machine"],
  args: z.object({ fix: MachineFixId }),
  // A Homebrew or npm install.
  timeoutMs: 10 * 60_000,
});

/** How many turns the agent of a fix gets: enough to install something into the home folder, no more. */
export const FIX_AGENT_MAX_TURNS = 30;
/** And what it may spend. */
export const FIX_AGENT_BUDGET_USD = 1;

/**
 * Has Claude Code on the machine do a fix the board can't run (one that would need sudo, or a command that failed),
 * without sudo, then has the runner check again. The runner refuses it where sudo works without a password.
 */
export const FIX_WITH_AGENT_OPERATION = defineMachineOperation({
  id: "fix-with-agent",
  agent: true,
  scopes: ["machine"],
  args: z.object({
    fix: MachineFixId,
    /** What the board calls the machine, for the agent's prompt. */
    machineName: z.string().trim().min(1).max(100),
    /** What the plain fix printed when it failed, for the agent to start from. */
    failedOutput: z.string().max(8_000).optional(),
  }),
  timeoutMs: 20 * 60_000,
});

/**
 * Deletes the stray files at T3 Code's Antigravity skill links on the machine (`T3_LINKS_FIX`), each checked again
 * first, then checks what is left. It takes nothing: the runner finds them itself, at the fixed link paths only.
 */
export const T3_LINKS_REPAIR_OPERATION = defineMachineOperation({
  id: "t3.antigravity-links.repair",
  scopes: ["machine"],
  args: z.object({}),
  // A few lstats and unlinks.
  timeoutMs: 30_000,
});

/** What the fix operations answer. */
export const MachineFixResult = z.object({
  /** The fix's command exited 0, or the agent ended without an error and its check passes. */
  ok: z.boolean(),
  exitCode: z.number().int().nullable(),
  /** The end of what it printed, with secrets taken out; for an agent, its last message. */
  output: z.string(),
  /**
   * Whether the fix's check passes now, as `fixVerifyCommand` says (for the T3 link repair, whether no broken link is
   * left); null when it couldn't be run.
   */
  verified: z.boolean().nullable(),
});
export type MachineFixResult = z.infer<typeof MachineFixResult>;

// ── The board's API ──────────────────────────────────────────────────────

export const FixMode = z.enum(["command", "agent"]);
export type FixMode = z.infer<typeof FixMode>;

/** `POST /api/fleet/:id/fixes`. */
export const StartMachineFixInput = z.object({ fix: MachineFixId, mode: FixMode });
export type StartMachineFixInput = z.infer<typeof StartMachineFixInput>;

/** A fix the board asked a machine for, as it goes. Kept in memory until dismissed, or the same fix starts again. */
export const MachineFixProgress = z.object({
  fix: MachineFixId,
  mode: FixMode,
  state: z.enum(["running", "done", "failed"]),
  /** What it printed (the end of it), or the agent's last message; null while running or when it said nothing. */
  output: z.string().nullable(),
  /** Why it failed, in a sentence; null unless failed. */
  error: z.string().nullable(),
  /** The fix's check, run on the machine when it ended; null when not run. */
  verified: z.boolean().nullable(),
  /**
   * The last Fix (the command) of this item failed, and none has worked since, so Fix with agent is offered for it,
   * whatever the agent did after.
   */
  commandFailed: z.boolean().default(false),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
});
export type MachineFixProgress = z.infer<typeof MachineFixProgress>;

/** `GET /api/fleet/:id/fixes`. */
export const MachineFixesResponse = z.object({ fixes: z.array(MachineFixProgress) });
export type MachineFixesResponse = z.infer<typeof MachineFixesResponse>;

import { readFileSync } from "node:fs";
import {
  AGENT_HARNESSES,
  type AgentHarness,
  type BoardConnectResult,
  type BoardDisconnectResult,
  type BoardMcpEntry,
  boardSwitchedOff,
  CLOUD_MCP_NAME,
  FLEET_DESCRIPTOR_PATH,
  PROVIDERS,
} from "@repo/contracts";
import { AppError } from "../../errors.ts";
import { homeEnvironment } from "../childEnv.ts";
import type { FetchFn } from "../t3/t3.ts";
import { messageOf } from "../util.ts";
import { resolveExecutable, runCli } from "./claudeCli.ts";
import { redact } from "./claudeTranscript.ts";
import {
  boardEntry,
  codexServers,
  freeBoardName,
  mcpConfigPath,
  mcpEntriesOf,
  type McpEntry,
  sameMcpUrl,
} from "./providers.ts";

// The board's MCP server in this machine's agent CLIs (docs/features/mcp.md#board-access): put there and taken out
// with each CLI's own `mcp add` and `mcp remove`, so the CLI writes its config and the board only reads it, for names
// and URLs. Entries are the user's for all projects; one stored for a single project counts as not there.

const COMMAND_TIMEOUT_MS = 30_000;
const PROBE_TIMEOUT_MS = 2_000;
/** What a command said is cut here: enough for its reason, not a whole log. */
const MAX_ERROR = 400;

/**
 * Once `signal` aborts, nobody hears what was done, so no further change is started and what was added is taken out
 * again. A command that is running ends by itself (COMMAND_TIMEOUT_MS): killed, it could leave the user's config half
 * written.
 */
export interface BoardAccess {
  connect(provider: AgentHarness, ours: BoardMcpEntry | null, signal: AbortSignal): Promise<BoardConnectResult>;
  /** Takes out `entry`, unless it is gone or its address was changed since. */
  disconnect(provider: AgentHarness, entry: BoardMcpEntry, signal: AbortSignal): Promise<BoardDisconnectResult>;
}

type CommandResult = { code: number | null; stdout: string; stderr: string };

export interface BoardAccessDeps {
  /** This machine's MCP endpoint, as its agents reach it. */
  mcpUrl: () => string;
  /** This runner's own id: an entry whose server answers with it is an old address of this machine. */
  instanceId: string;
  userHome: string;
  env?: () => NodeJS.ProcessEnv;
  platform?: () => NodeJS.Platform;
  /** The CLI path set for this machine, or null for the one on PATH. */
  cliFor: (provider: AgentHarness) => string | null;
  fetch: FetchFn;
  /** Tests: runs the CLI. */
  run?: (exe: string, args: string[], env: Record<string, string>) => Promise<CommandResult>;
}

/**
 * One command at a time on this machine, whichever board's store asks: two writing one CLI's config at once could lose
 * either's change.
 */
let last: Promise<unknown> = Promise.resolve();
const inTurn = <T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> => {
  const next = last.then(() => {
    signal.throwIfAborted();
    return work();
  });
  last = next.catch(() => undefined);
  return next;
};

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** The origin of a URL on this computer, else null. */
const loopbackOrigin = (value: string): string | null => {
  try {
    const url = new URL(value);
    return LOOPBACK.has(url.hostname.toLowerCase()) ? url.origin : null;
  } catch {
    return null;
  }
};

/**
 * Whether an entry is still the one Cortex recorded, to the letter: with another host, a token in its query or anything
 * else changed, it is the user's now, though it leads to the same board (sameMcpUrl).
 */
const isEntry = (entry: McpEntry, other: BoardMcpEntry | null): boolean =>
  other !== null && entry.name === other.name && entry.url === other.url;

export function createBoardAccess(deps: BoardAccessDeps): BoardAccess {
  const hostEnv = () => homeEnvironment(deps.userHome, deps.env?.() ?? process.env);
  const run =
    deps.run ??
    ((exe: string, args: string[], env: Record<string, string>) =>
      runCli(exe, args, { cwd: deps.userHome, env, timeoutMs: COMMAND_TIMEOUT_MS, label: "The command" }));

  const entriesOf = (provider: AgentHarness): McpEntry[] => {
    const path = mcpConfigPath(provider, deps.userHome, hostEnv());
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new AppError("CONFLICT", `Couldn't read ${path}: ${messageOf(error)}`);
    }
    if (provider === "codex") {
      const servers = codexServers(text);
      if (!servers) throw new AppError("CONFLICT", `${path} isn't valid TOML, so nothing was changed in it`);
      return servers;
    }
    // agy creates the file empty.
    if (!text.trim()) return [];
    try {
      return mcpEntriesOf(JSON.parse(text));
    } catch {
      throw new AppError("CONFLICT", `${path} isn't valid JSON, so nothing was changed in it`);
    }
  };

  const cliOf = (provider: AgentHarness): string => {
    const set = deps.cliFor(provider);
    const { cli, label } = AGENT_HARNESSES[provider];
    const exe = resolveExecutable(set?.trim() || cli, hostEnv(), deps.platform?.() ?? process.platform);
    if (!exe) {
      throw new AppError("CONFLICT", set ? `${label} isn't at ${set}` : `${label} (${cli}) isn't installed here`);
    }
    return exe;
  };

  /** Runs one of the CLI's `mcp` commands as a list of arguments. Throws with what it said when it fails. */
  const command = async (provider: AgentHarness, args: string[]): Promise<void> => {
    const shown = [AGENT_HARNESSES[provider].cli, ...args].join(" ");
    let result: CommandResult;
    try {
      result = await run(cliOf(provider), args, hostEnv());
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError("CONFLICT", `\`${shown}\` failed: ${redact(messageOf(error)).slice(0, MAX_ERROR)}`);
    }
    if (result.code === 0) return;
    const said = redact(result.stderr.trim() || result.stdout.trim()).slice(0, MAX_ERROR);
    throw new AppError("CONFLICT", `\`${shown}\` failed: ${said || `it exited with code ${result.code}`}`);
  };

  const argsOf = (provider: AgentHarness) => PROVIDERS[provider].mcpArgs!;
  const remove = (provider: AgentHarness, name: string) => command(provider, argsOf(provider).remove(name));

  /**
   * Whether an entry under our name with another address is this machine's own: this same runner answers there, and it
   * is the endpoint for every board, as ours is. One with another path was put there for something else, such as one
   * board alone (`/b/<id>/mcp`). One where nothing answers may be another board's, or any server of the user's, that
   * isn't running now, and taking it out would lose its headers. One at the address we have now works as it is, so it is
   * never replaced, however many there are.
   */
  const isThisRunner = async (entry: McpEntry, signal: AbortSignal): Promise<boolean> => {
    if (entry.url !== null && sameMcpUrl(entry.url, deps.mcpUrl())) return false;
    const origin = entry.url === null ? null : loopbackOrigin(entry.url);
    if (origin === null || !sameMcpUrl(entry.url!, `${origin}${new URL(deps.mcpUrl()).pathname}`)) return false;
    try {
      const response = await deps.fetch(`${origin}${FLEET_DESCRIPTOR_PATH}`, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]),
        redirect: "manual",
      });
      return ((await response.json()) as { instanceId?: unknown } | null)?.instanceId === deps.instanceId;
    } catch {
      return false;
    }
  };

  const connect: BoardAccess["connect"] = async (provider, ours, signal) => {
    const url = deps.mcpUrl();
    const entries = entriesOf(provider);
    const present = boardEntry(entries, url);
    // Theirs to switch on again: a second entry beside it, or one written over it, would undo what they chose.
    if (present?.disabled) throw new AppError("CONFLICT", boardSwitchedOff(provider, present.name));
    // Replaced: what Cortex added here before, and our name on another address this runner answers at.
    for (const entry of entries) {
      if (entry === present) continue;
      const old = isEntry(entry, ours);
      if (old || (entry.name === CLOUD_MCP_NAME && !entry.disabled && (await isThisRunner(entry, signal)))) {
        signal.throwIfAborted();
        await remove(provider, entry.name);
      }
    }
    if (present) return { ours: isEntry(present, ours) ? ours : null };
    const name = freeBoardName(entriesOf(provider));
    const written = () =>
      entriesOf(provider).find((e) => e.name === name && e.url !== null && sameMcpUrl(e.url, url)) ?? null;
    signal.throwIfAborted();
    try {
      await command(provider, argsOf(provider).add(name, url));
      signal.throwIfAborted();
    } catch (error) {
      // Cortex hears only that it failed, so an entry left behind would pass for the user's and never be taken out.
      try {
        if (written()) await remove(provider, name);
      } catch {
        // What stopped or failed it is the reason to give.
      }
      throw error;
    }
    const added = written();
    if (!added) {
      const { label } = AGENT_HARNESSES[provider];
      throw new AppError("CONFLICT", `${label} said it added the board, but its config doesn't list it`);
    }
    // As the CLI wrote it, which is what is compared when it is to be taken out.
    return { ours: { name, url: added.url! } };
  };

  const disconnect = async (provider: AgentHarness, entry: BoardMcpEntry): Promise<BoardDisconnectResult> => {
    if (!entriesOf(provider).some((e) => isEntry(e, entry))) return { removed: false };
    await remove(provider, entry.name);
    return { removed: true };
  };

  return {
    connect: (provider, ours, signal) => inTurn(signal, () => connect(provider, ours, signal)),
    disconnect: (provider, entry, signal) => inTurn(signal, () => disconnect(provider, entry)),
  };
}

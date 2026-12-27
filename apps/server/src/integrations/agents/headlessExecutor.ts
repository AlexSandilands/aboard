import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BRAND, type AgentHarness } from "@repo/contracts";
import { RUN_TOKEN_ENV, type HookSlice, type RunToolScope } from "../../mcp/runTokens.ts";
import {
  BOARD_TOKEN_ENV,
  boardMcpConfig,
  headlessEnvironment,
  keepsUserMcpServers,
  mcpWaitEnv,
  runHeadlessAgent,
  runToolsMcpConfig,
  type AgentArgsInput,
  type AgentOutcome,
  type HeadlessDriver,
  type MintedRunTools,
  type RunAgent,
} from "./headlessAgent.ts";
import { defaultRunGit, type RunGit } from "../backup/backup.ts";
import { cliPath, executableVersion } from "./claudeCli.ts";
import { headlessDriverFor, withDriverArgs } from "./headlessDrivers.ts";
import { messageOf, type Logger } from "../util.ts";

// The single seam every headless agent call runs through (docs/features/sail.md#headless-drivers). Built once
// in integrations/index.ts with the process runner and run-tool minting, and handed to the Sail runner, the
// board reviewer, issue import, Ask and project checklists. Argv drivers keep their `args` and `parse`; a driver
// that holds a conversation (ACP, or a test double) implements `run(job)` itself.

/** How much longer than its timeout a run's tools stay usable: the run is stopped at its timeout and revokes them. */
const RUN_TOOLS_GRACE_MS = 5 * 60_000;

/** Mints a run's board-served tools (`/mcp/run`): the endpoint URL, bearer token and revoker. */
export interface RunToolsMinter {
  mint(runId: string, scope: RunToolScope, ttlMs: number): { url: string; token: string; revoke: () => void };
}

/** One headless job handed to the executor. */
export interface HeadlessRunJob {
  /** The provider's CLI path from Settings → Providers; null looks it up on PATH. */
  cli: string | null;
  cwd: string;
  /** Folders outside `cwd` the run may read (e.g. a task's screenshot folders). */
  readDirs?: readonly string[];
  prompt: string;
  /** The structured run parameters: access, budget, session id, model, effort, schema, isolation, tool rules, etc. */
  input: AgentArgsInput;
  timeoutMs: number;
  /** Extra environment variables added on top of childEnvironment (e.g. push guard, MCP wait). */
  env?: Record<string, string>;
  /** Ends the agent and what it started when aborted. */
  signal?: AbortSignal;
  /**
   * Awaited last before the agent's process is created, after the run's tools and MCP setup: a throw starts nothing.
   * A machine checks its start lease here (ADR 0048).
   */
  beforeStart?: () => Promise<void>;
  /** Called once as soon as the run's session id is known (for drivers whose CLI picks its own). */
  onSessionId?: (sessionId: string) => void;
  /**
   * Called with what the run's owner should know about how it is held (its file reads aren't confined, and why), before
   * the agent's process is created: a run that then fails, times out or is stopped was held that way too.
   */
  onNote?: (note: string) => void;
  /** Board-served run tools (`/mcp/run`) the executor mints before the run and revokes when it ends. */
  runTools?: { runId?: string; scope: RunToolScope };
  /**
   * Optional argv override for a caller that keeps a tighter or specialised flag list on an argv driver
   * (Claude Code's `headlessArgs` and `importArgs`). Ignored when the driver implements `run(job)` itself.
   */
  args?: (input: AgentArgsInput, readDirs: readonly string[]) => string[];
}

export interface HeadlessExecutorDeps {
  /** Runs one argv-based CLI process to completion. Defaults to `runHeadlessAgent`. */
  runAgent?: RunAgent;
  /** Mints a run's board-served tools (`/mcp/run`), paired with the server's URL. */
  runTools?: RunToolsMinter;
  /**
   * This board's MCP endpoint and API token. A run that keeps the user's MCP servers gets it in place of their
   * registration under the board's name (`ownMcp`), so it works on the board that started it: not the user's main
   * board from a sandbox, nor another board on the same machine from a runner.
   */
  boardMcp?: () => { url: string; token: string | null };
  /** The user's home folder, where a conversation driver reads the MCP servers they set up in its CLI. */
  userHome?: string;
  /** Resolves a harness to its driver; defaults to `headlessDriverFor`. */
  driverFor?: (harness: AgentHarness) => HeadlessDriver;
  /**
   * What a driver's CLI prints for `--version`, asked before a run whose lockdown depends on it (`confinesReads`), with
   * the job's CLI, folder and environment, so the CLI that answers is the one that runs. Defaults to the CLI
   * itself, or to null beside a fake `runAgent`, where there is no CLI to ask.
   */
  cliVersion?: (driver: HeadlessDriver, job: Pick<HeadlessRunJob, "cli" | "cwd" | "env">) => Promise<string | null>;
  /** The platform the runs are on; this process's by default. */
  platform?: NodeJS.Platform;
  /** Finds the git folder of a run's checkout (`sharedGitFolder`). */
  runGit?: RunGit;
  log?: Logger;
}

export interface HeadlessExecutor {
  /** Resolves a harness to its driver (`headlessDriverFor` unless overridden, e.g. in tests). */
  driverFor(harness: AgentHarness): HeadlessDriver;
  /** Runs one headless job on `driver` and returns its outcome. */
  run(driver: HeadlessDriver, job: HeadlessRunJob): Promise<AgentOutcome>;
  /** True when argv drivers spawn a real CLI process (false when a test injected a fake `runAgent`). */
  readonly realProcess: boolean;
}

interface MintedToolsHandle extends MintedRunTools {
  release(): Promise<void>;
}

export function createHeadlessExecutor(deps: HeadlessExecutorDeps = {}): HeadlessExecutor {
  const runAgent = deps.runAgent ?? runHeadlessAgent;
  const driverFor = deps.driverFor ?? headlessDriverFor;
  const log = deps.log ?? console;
  const realProcess = deps.runAgent === undefined;
  const platform = deps.platform ?? process.platform;
  const runGit = deps.runGit ?? defaultRunGit;
  const cliVersion: NonNullable<HeadlessExecutorDeps["cliVersion"]> =
    deps.cliVersion ??
    (realProcess
      ? async (driver, { cli, cwd, env }) =>
          executableVersion(cliPath(cli, driver.command, driver.label), driver.label, {
            cwd,
            env: headlessEnvironment(env),
          })
      : () => Promise.resolve(null));

  /**
   * Holds the run's file reads to its folder where the driver can. The user's own input (isolated) may also be read
   * against its history and pictures: the git folder a linked worktree shares with its repository, and the job's
   * folders. An untrusted run gets neither, since that git folder holds more than the change it reads.
   */
  const confinedReads = async (
    driver: HeadlessDriver,
    job: HeadlessRunJob,
    input: AgentArgsInput,
    readDirs: readonly string[],
  ): Promise<AgentArgsInput["confinedReads"]> => {
    const version = () => cliVersion(driver, job);
    const answer = await driver.confinesReads?.({ input, platform, version });
    if (!answer?.confined) {
      if (answer?.why) {
        log.warn(`[headless] ${answer.why}`);
        job.onNote?.(answer.why);
      }
      return undefined;
    }
    if (input.untrusted) return { alsoRead: [] };
    const gitFolder = await sharedGitFolder(runGit, job.cwd);
    return { alsoRead: await bothSpellings([...(gitFolder ? [gitFolder] : []), ...readDirs]) };
  };

  /**
   * Mints a run's board-served tools: a token bound to the run and its scope, living a little longer than the run
   * may, and the MCP config naming them, in a folder of its own outside the worktree (it carries the token, so the
   * agent's file tools can't reach it). `release` revokes the token and removes the folder.
   */
  const mintRunTools = async (runId: string, scope: RunToolScope, timeoutMs: number): Promise<MintedToolsHandle> => {
    if (!deps.runTools) throw new Error("The board's run tools aren't available to the runner");
    const minted = deps.runTools.mint(runId, scope, timeoutMs + RUN_TOOLS_GRACE_MS);
    let dir: string | null = null;
    try {
      dir = await mkdtemp(join(tmpdir(), `${BRAND.id}-run-tools-`));
      const configPath = join(dir, "mcp.json");
      await writeFile(configPath, runToolsMcpConfig(minted.url, minted.token), { mode: 0o600 });
      const folder = dir;
      return {
        url: minted.url,
        token: minted.token,
        configPath,
        release: async () => {
          minted.revoke();
          await rm(folder, { recursive: true, force: true }).catch((error: unknown) => {
            log.warn(`[headless] couldn't remove ${folder}: ${messageOf(error)}`);
          });
        },
      };
    } catch (error) {
      minted.revoke();
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => null);
      throw error;
    }
  };

  /**
   * The board's own MCP config for a run that keeps the user's servers, in a folder of its own outside the worktree (it
   * may carry the board's token). `release` removes the folder.
   */
  const writeOwnMcp = async (board: { url: string; token: string | null }) => {
    const dir = await mkdtemp(join(tmpdir(), `${BRAND.id}-mcp-`));
    const release = () =>
      rm(dir, { recursive: true, force: true }).catch((error: unknown) => {
        log.warn(`[headless] couldn't remove ${dir}: ${messageOf(error)}`);
      });
    const configPath = join(dir, "mcp.json");
    try {
      await writeFile(configPath, boardMcpConfig(board.url, board.token), { mode: 0o600 });
    } catch (error) {
      await release();
      throw error;
    }
    return { ownMcp: { url: board.url, configPath, token: board.token !== null }, token: board.token, release };
  };

  return {
    driverFor,
    realProcess,

    async run(driver, requested) {
      // A no-tools request on a CLI that can't be started with none runs read-only, isolated, in an empty folder the
      // seam makes itself: the caller's folder may hold anything (noToolsFallback).
      const fallbackDir = noToolsFallbackNeeded(driver, requested.input)
        ? await mkdtemp(join(tmpdir(), `${BRAND.id}-no-tools-`))
        : null;
      try {
        return await runJob(driver, fallbackDir ? noToolsFallback(requested, fallbackDir) : requested);
      } finally {
        if (fallbackDir) {
          await rm(fallbackDir, { recursive: true, force: true }).catch((error: unknown) => {
            log.warn(`[headless] couldn't remove ${fallbackDir}: ${messageOf(error)}`);
          });
        }
      }
    },
  };

  async function runJob(driver: HeadlessDriver, job: HeadlessRunJob): Promise<AgentOutcome> {
    const readDirs = job.readDirs ?? job.input.readDirs ?? [];
    const conversation = driver.run !== undefined;
    const scope = conversation ? withServedTools(driver, job, readDirs) : (job.runTools?.scope ?? null);
    const runId = job.runTools?.runId ?? randomUUID();
    const tools = scope ? await mintRunTools(runId, scope, job.timeoutMs) : null;
    const { runTools: minter } = deps;
    let reportedSessionId = false;
    const reportSessionId = job.onSessionId
      ? (id: string) => {
          if (reportedSessionId) return;
          reportedSessionId = true;
          job.onSessionId!(id);
        }
      : undefined;
    let own: Awaited<ReturnType<typeof writeOwnMcp>> | null = null;
    try {
      own = deps.boardMcp && keepsUserMcpServers(job.input) ? await writeOwnMcp(deps.boardMcp()) : null;
      const argsInput: AgentArgsInput = {
        ...job.input,
        ...(readDirs.length > 0 ? { readDirs } : {}),
        ...(tools ? { runTools: { url: tools.url, configPath: tools.configPath } } : {}),
        ...(own ? { ownMcp: own.ownMcp } : {}),
      };
      // The user's other entries for a board, switched off so the run has exactly one.
      const hidden =
        own && deps.userHome && driver.otherBoards
          ? await driver.otherBoards({ userHome: deps.userHome, cwd: job.cwd, url: own.ownMcp.url })
          : [];
      if (own && hidden.length > 0) argsInput.ownMcp = { ...own.ownMcp, hidden };
      const refusal =
        own && deps.userHome ? await driver.ownMcpRefusal?.({ input: argsInput, userHome: deps.userHome }) : null;
      if (refusal) throw new Error(refusal);
      const confined = await confinedReads(driver, job, argsInput, readDirs);
      if (confined) argsInput.confinedReads = confined;
      const env: Record<string, string> = {
        ...job.env,
        ...mcpWaitEnv({
          access: argsInput.access,
          untrusted: argsInput.untrusted,
          tools: argsInput.tools,
          runTools: Boolean(tools ?? argsInput.runTools),
        }),
        ...(tools && driver.runTokenFromEnv ? { [RUN_TOKEN_ENV]: tools.token } : {}),
        ...(own?.token && driver.runTokenFromEnv ? { [BOARD_TOKEN_ENV]: own.token } : {}),
      };

      if (conversation && driver.run) {
        const outcome = await driver.run({
          cli: job.cli,
          cwd: job.cwd,
          readDirs,
          prompt: job.prompt,
          input: argsInput,
          timeoutMs: job.timeoutMs,
          env,
          ...(deps.userHome ? { userHome: deps.userHome } : {}),
          ...(job.signal ? { signal: job.signal } : {}),
          ...(job.beforeStart ? { beforeSpawn: job.beforeStart } : {}),
          ...(reportSessionId ? { onSessionId: reportSessionId } : {}),
          ...(own ? { boardMcp: { url: own.ownMcp.url, token: own.token } } : {}),
          ...(minter
            ? {
                mintHook: (slice: HookSlice) => {
                  const minted = minter.mint(runId, { hook: slice }, job.timeoutMs + RUN_TOOLS_GRACE_MS);
                  // RUN_HOOK_PATH, beside the run's tools.
                  return { ...minted, url: `${minted.url}/hook` };
                },
              }
            : {}),
          ...(tools
            ? {
                runTools: {
                  url: tools.url,
                  token: tools.token,
                  configPath: tools.configPath,
                  ...(scope?.workspace ? { workspace: true } : {}),
                  ...(scope?.result ? { result: scope.result.box } : {}),
                },
              }
            : {}),
        });
        if (outcome.sessionId && !driver.capabilities.presetSessionId) reportSessionId?.(outcome.sessionId);
        return outcome;
      }

      if (!driver.args || !driver.parse) {
        throw new Error(`${driver.label} driver implements neither run() nor args()/parse()`);
      }
      const argvDriver = {
        args: (input: AgentArgsInput) => driver.args!(input),
        ...(driver.schemaFile ? { schemaFile: driver.schemaFile } : {}),
      };
      const runWithArgs = async (args: string[]) => {
        // Nothing is awaited between this and the process: the agent starts only under what it allows.
        await job.beforeStart?.();
        // Stopped while that was asked: nothing starts.
        if (job.signal?.aborted)
          throw job.signal.reason instanceof Error ? job.signal.reason : new Error("The run was stopped");
        return runAgent({
          cli: job.cli,
          command: driver.command,
          label: driver.label,
          cwd: job.cwd,
          prompt: job.prompt,
          timeoutMs: job.timeoutMs,
          ...(Object.keys(env).length > 0 ? { env } : {}),
          ...(job.signal ? { signal: job.signal } : {}),
          ...(driver.sessionIdOf && reportSessionId
            ? {
                onStdoutLine: (line: string) => {
                  const id = driver.sessionIdOf?.(line);
                  if (id) reportSessionId(id);
                },
              }
            : {}),
          args,
        });
      };
      const stdout = job.args
        ? await runWithArgs(job.args(argsInput, readDirs))
        : await withDriverArgs(argvDriver, argsInput, runWithArgs);
      const outcome = driver.parse(stdout, argsInput.outputSchema);
      // A run whose id came only in its final output (a fake, or a line the stream split oddly) is still linked.
      if (outcome.sessionId && !driver.capabilities.presetSessionId) reportSessionId?.(outcome.sessionId);
      return outcome;
    } finally {
      await tools?.release();
      await own?.release();
    }
  }
}

/**
 * The run tools of a job its driver runs as a conversation: what the job asked for, plus what the driver has the board
 * serve in place of its CLI's own (`HeadlessDriver.serves`): the run's folder for a read-only run, and the result tool
 * for a run with an output schema. A no-tools run gets the result tool alone, nothing it asked for beyond it. Null when
 * that leaves nothing to serve.
 */
export function withServedTools(
  driver: Pick<HeadlessDriver, "serves">,
  job: Pick<HeadlessRunJob, "cwd" | "input" | "runTools">,
  readDirs: readonly string[],
): RunToolScope | null {
  const scope: RunToolScope = job.input.access === "none" ? {} : { ...job.runTools?.scope };
  if (driver.serves?.workspace && job.input.access === "read-only") scope.workspace = { root: job.cwd, readDirs };
  if (driver.serves?.result && job.input.outputSchema) {
    scope.result = { schema: job.input.outputSchema, box: { value: undefined, calls: 0 } };
  }
  return Object.keys(scope).length > 0 ? scope : null;
}

/**
 * The git folder a linked worktree shares with its repository, outside `cwd`, or null. Only where `cwd` is the worktree
 * itself (its `.git` is a file): an ordinary checkout has its git folder inside, and an empty folder must not find the
 * repository of a folder above it. So a run that needs git starts at the top of its checkout (`reviewTaskOperation`).
 */
async function sharedGitFolder(runGit: RunGit, cwd: string): Promise<string | null> {
  const linked = await stat(join(cwd, ".git")).catch(() => null);
  if (!linked?.isFile()) return null;
  const found = await runGit(["rev-parse", "--git-common-dir"], cwd).catch(() => null);
  const printed = found?.code === 0 ? found.stdout.trim() : "";
  return printed ? resolve(cwd, printed) : null;
}

/** Each folder as it is named and, where a link leads to it, as it really is: a sandbox shows only what it is given. */
async function bothSpellings(folders: readonly string[]): Promise<string[]> {
  const real = await Promise.all(folders.map((folder) => realpath(folder).catch(() => folder)));
  return [...new Set(folders.flatMap((folder, i) => [folder, real[i]!]))];
}

/** Whether a no-tools request on this driver takes the fallback: its CLI can't be started with no tools at all. */
export const noToolsFallbackNeeded = (driver: HeadlessDriver, input: Pick<AgentArgsInput, "access">): boolean =>
  input.access === "none" && driver.capabilities.noTools !== true;

/**
 * A no-tools job as a CLI that can't be started with none runs it: read-only and held apart from the user's setup
 * (`isolated`), keeping nothing to resume, in `cwd`, an empty folder the seam made for it. Whatever the job asked to
 * reach beyond its prompt goes: run tools, extra tools, the folders it may read and the board's own server, which a
 * no-tools run never has either, and an argv override, which is Claude Code's. What is asked before it starts stays. The resolver grades `noTools` relaxed
 * for such a CLI, and the run carries that note.
 */
export function noToolsFallback(job: HeadlessRunJob, cwd: string): HeadlessRunJob {
  const input: AgentArgsInput = { ...job.input, access: "read-only", isolated: true, ephemeral: true };
  for (const key of ["tools", "deniedTools", "readDirs", "runTools", "ownMcp"] as const) delete input[key];
  return {
    cli: job.cli,
    cwd,
    prompt: job.prompt,
    input,
    timeoutMs: job.timeoutMs,
    ...(job.env ? { env: job.env } : {}),
    ...(job.signal ? { signal: job.signal } : {}),
    ...(job.onSessionId ? { onSessionId: job.onSessionId } : {}),
    ...(job.onNote ? { onNote: job.onNote } : {}),
    // Still asked right before the process: a machine's start lease and Start planned's last word (ADR 0048).
    ...(job.beforeStart ? { beforeStart: job.beforeStart } : {}),
  };
}

/** Shared default executor with real CLI spawning and no run-tool minter, for direct/standalone callers. */
export const defaultHeadlessExecutor: HeadlessExecutor = createHeadlessExecutor();

/** Turns an optional executor or legacy `RunAgent` test fake into a `HeadlessExecutor`. */
export const asHeadlessExecutor = (executor?: HeadlessExecutor | RunAgent): HeadlessExecutor =>
  executor === undefined
    ? defaultHeadlessExecutor
    : typeof executor === "function"
      ? createHeadlessExecutor({ runAgent: executor })
      : executor;

import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addTokenUsage,
  BRAND,
  mcpRuleOf,
  userMcpServers,
  type AgentHarness,
  type CliEffort,
  type TokenUsage,
} from "@repo/contracts";
import { RESULT_TOOL } from "../../mcp/resultTool.ts";
import { RUN_SERVER_NAME } from "../../mcp/runTokens.ts";
import { childEnvironment } from "../childEnv.ts";
import { resolveExecutable } from "../agents/claudeCli.ts";
import type { AgentAccess, AgentOutcome, DriverRunJob } from "../agents/headlessAgent.ts";
import {
  judge,
  refusalsLine,
  requestOf,
  resolvePath,
  runPolicy,
  type CallShape,
  type RunPolicy,
  type ToolRequest,
  type Verdict,
} from "../agents/runPolicy.ts";
import { acpTurnUsage } from "../usage/runUsage.ts";
import { AcpError, AcpExitError, startAcp, type AcpConnection } from "./client.ts";

// A headless driver that holds a conversation over the Agent Client Protocol (docs/features/sail.md#the-acp-driver):
// one agent process per run, with a config folder of its own that the profile fills so the agent asks before every tool
// call; the board answers each request by the run's policy (runPolicy.ts), serves the run's tools (its folder, its
// answer) over `/mcp/run`, and takes the answer when the turn ends. A read-only or no-tools run works in an empty folder
// and keeps nothing; an edit works in its worktree, with the user's own setup and the board that started it, and keeps
// a conversation the user can reopen. Nothing here is one agent's: what is (how to start it, its settings, how it
// names tools) is its profile.

/**
 * A run's temp folders carry the board's process id, so the sweep at startup (sweepStaleAcpDirs) can tell the ones a
 * dead process left behind from those of a board, a sandbox or a runner that is still going.
 */
function acpDirPrefix(kind: "config" | "cwd"): string {
  return `${BRAND.id}-acp-${kind === "cwd" ? "cwd-" : ""}${process.pid}-`;
}

const ACP_DIR = new RegExp(`^${BRAND.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-acp-(?:cwd-)?(\\d+)-`);

/**
 * Removes the run folders (`<brand>-acp-<pid>-*`, `<brand>-acp-cwd-<pid>-*`) of processes that are gone: a board that
 * restarted mid-run never reached the `finally` that removes them. Called once at startup, before any run starts.
 * Folders without a process id (older boards, tests' own) are left alone, as are links and files at the top level.
 * Inside a config folder, `rm` removes the links to the user's own setup without following them.
 */
export async function sweepStaleAcpDirs(
  root: string,
  isAlive: (pid: number) => boolean,
  log: (message: string, error?: unknown) => void = (message, error) => console.warn(message, error),
): Promise<void> {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const pid = ACP_DIR.exec(entry.name)?.[1];
    if (pid === undefined || !entry.isDirectory() || isAlive(Number(pid))) continue;
    const path = join(root, entry.name);
    try {
      await rm(path, { recursive: true, force: true });
    } catch (error) {
      log(`Couldn't remove ${path}, left behind by a run that didn't finish:`, error);
    }
  }
}

/** What makes one ACP agent different from another. */
export interface AcpProfile {
  harness: AgentHarness;
  /** Its name on PATH. */
  command: string;
  /** How runs and errors name it. */
  label: string;
  /** Its argv for one run, given the run's own config folder. */
  args(configDir: string, access: AgentAccess): string[];
  /**
   * Fills the run's config folder: every tool call asks first, and a hook (if the agent has one) refuses ahead of the
   * call what `policy` refuses, so a refusal doesn't end the turn. For a read-only or no-tools run none of the user's
   * own servers or settings load; for an edit they do, but for their registration of the board when the run has the
   * board's own. The hook asks the board, at `hook`; prepare checks that it refuses what it must, and throws when it
   * doesn't, so the run never starts unlocked.
   */
  prepare(run: AcpPrepare): Promise<void>;
  /** How the agent's tools carry what the policy reads (the file a read names, a command line, a proxied MCP call). */
  calls: CallShape;
  /** An agent with a PreToolUse hook: the board answers it (`/mcp/run/hook`) by the run's policy. */
  lockdownHook?: boolean;
  /**
   * An agent that can run an edit: its own tools such a run turns off, each with why. Without it an edit is refused.
   */
  edit?: { offTools: Readonly<Record<string, string>> };
  /** The name the agent gives a tool of an MCP server; `*` for the tool gives a prefix that covers all of them. */
  mcpToolName(server: string, tool: string): string;
  /**
   * The tool's name in a permission request's or update's `toolCall`, from the field the agent fills with it; null
   * when it has none, which the policy refuses. Never the call's `title`: that is free text (a command line, say).
   */
  toolNameOf: (toolCall: unknown) => string | null;
  /** Whether a `tool_call_update` is the agent saying its hook refused the call (the turn carries on). */
  hookRefused?: (update: unknown) => boolean;
  /**
   * The error a failed `tool_call_update` gives when the hook itself couldn't run (it crashed, timed out, printed
   * nonsense), else null. The agent then fails every call, so the run fails, and this says why.
   */
  hookBroken?: (update: unknown) => string | null;
  /**
   * session/new's `_meta`, carrying the driver's own instructions on top of the agent's system prompt, and whatever the
   * agent needs to load the session's MCP servers (`servers`, their names) with their tools under their own names.
   */
  sessionMeta(instructions: string, servers: readonly string[]): Record<string, unknown>;
  /** The requests that set the session's model and effort, in order. */
  modelRequests(
    model: string | null,
    effort: CliEffort | null,
  ): Array<{ method: string; params: Record<string, unknown> }>;
  /** Extra environment variables the agent needs. */
  env?(): Record<string, string>;
  /**
   * The entries of the user's own MCP servers by these names, as `session/new` takes them, read (never written) from
   * the agent's own config under the user's home folder. Throws for a name it doesn't have, saying so. An agent without
   * it can't run a request that uses the user's servers.
   */
  userMcpServers?(userHome: string, servers: readonly string[]): Promise<Array<Record<string, unknown>>>;
  /** The error a turn's text reports, for an agent that says it failed in its reply rather than as an error. */
  failureIn?(text: string): string | null;
}

/** Where the run's lockdown hook asks about a call, and the token it asks with. */
export interface AcpHook {
  url: string;
  token: string;
}

/** What a profile's `prepare` is given. */
export interface AcpPrepare {
  configDir: string;
  access: AgentAccess;
  policy: RunPolicy;
  hook: AcpHook | null;
  /** The user's home folder, where an edit finds their own setup. */
  userHome?: string;
  /**
   * The MCP address of the board's own server, when the run has it: it takes the place of the user's registration of
   * it, and their other entries for a board are left out (otherBoardNames). Null without one.
   */
  ownBoard: string | null;
}

/** Why a turn that didn't end normally ended, by ACP's StopReason. */
const STOP_REASONS: Record<string, string> = {
  cancelled: "its turn was cancelled",
  max_tokens: "it ran out of output tokens",
  max_turn_requests: "it reached its limit of model requests in one turn",
  refusal: "the model refused to go on",
};

const formatDuration = (ms: number): string =>
  ms >= 120_000 ? `${Math.round(ms / 60_000)} minutes` : `${Math.round(ms / 1000)} seconds`;

/** An error's own text is cut here, as the other drivers cut theirs. */
const clip = (text: string) => (text.length > 500 ? `${text.slice(0, 500)}…` : text);

const field = (value: unknown, key: string): unknown =>
  value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;

/** The note every run on this driver but an edit carries: it keeps no conversation the user could reopen. */
export const ACP_NOT_REOPENABLE = (label: string) =>
  `${label} ran this in a conversation of its own that is removed when the run ends, so it can't be reopened.`;

/** The instructions the driver adds to the agent's system prompt: where its folder is and which tools it has. */
export function acpInstructions(job: DriverRunJob, toolName: (tool: string) => string): string {
  const readOnly = job.input.access === "read-only";
  const served = Boolean(job.runTools);
  const lines = [`You are running headless for ${BRAND.name}: nobody is there to answer a question, so don't ask one.`];
  if (job.input.access === "edit") {
    lines.push(
      `You work in ${job.cwd}. ${BRAND.name} checks each of your tool calls before it runs, and refuses merging a pull request (gh pr merge, or a gh api call that merges), pushing past the push guard (git push --no-verify), MCP tools you weren't given, timers, messages to other conversations and questions. A refused call says why: don't try it again another way, carry on with the rest of your task.`,
    );
  } else if (readOnly) {
    lines.push(
      `The folder you work on is ${job.cwd}. Your own workspace folder is empty on purpose: read the files of ${job.cwd} by their absolute paths with your file-reading tool.`,
    );
    if (job.readDirs.length > 0) lines.push(`You may also read the files under ${job.readDirs.join(", ")}.`);
    if (served && job.runTools?.workspace) {
      lines.push(
        `To find your way around ${job.cwd}, use ${toolName("list_files")} and ${toolName("search_files")}, and ${toolName("git_status")}, ${toolName("git_log")}, ${toolName("git_diff")}, ${toolName("git_show")} and ${toolName("git_merge_base")} for its git history. You can't run commands: where you are told to run a git command, call the matching tool instead (git merge-base: ${toolName("git_merge_base")}; git diff: ${toolName("git_diff")}; git status: ${toolName("git_status")}; git log: ${toolName("git_log")}; git show: ${toolName("git_show")}).`,
      );
    }
    lines.push(
      "Reading those folders and calling the tools you were given is all you can do: writing files, running commands, searching the web, subagents and timers are turned off, and any other call is refused.",
    );
  } else {
    lines.push("You have no tools to read files or run commands here: answer from what you are given.");
  }
  if (job.runTools?.result) {
    lines.push(
      `When your work is done, hand in your answer by calling ${toolName(RESULT_TOOL)} with the answer itself as its arguments, in the shape the task asks for. That call is how your answer reaches ${BRAND.name}; text you write after it isn't read.`,
    );
  }
  return lines.join("\n");
}

/**
 * What an edit run is told when a permission request the board refused ended its turn (agy does, the hook's refusals
 * aside: fixture acp-edit-refusal-reprompt.jsonl), so it carries on with the rest of its task.
 */
export const REFUSAL_REPROMPT = (request: ToolRequest, reason: string) =>
  `${BRAND.name} refused your last tool call (${request.command ? `${request.tool} \`${request.command}\`` : request.tool}): ${reason}. Don't try it again in any form; carry on with the rest of your task.`;

/** How many times an edit run is prompted again after a refusal ended its turn, before the run fails. */
const MAX_REFUSAL_REPROMPTS = 3;

/** What the run asks again when its turn ended without handing in an answer. */
export const RESULT_REMINDER = (tool: string) =>
  `You ended your turn without handing in your answer. Call ${tool} now, with your answer as its arguments in the shape the task asks for: it is the only way your answer reaches ${BRAND.name}.`;

/** A conversation driver's `run`, for one profile. */
export function createAcpDriver(profile: AcpProfile): (job: DriverRunJob) => Promise<AgentOutcome> {
  return async (job) => {
    const access = job.input.access;
    const edit = access === "edit";
    if (edit && !profile.edit) throw new Error(`${profile.label} can't run an edit over ACP`);
    const { signal } = job;
    if (signal?.aborted) throw abortReason(signal);
    const exe = resolveExecutable(job.cli?.trim() || profile.command);
    if (!exe) {
      throw new Error(
        job.cli
          ? `${profile.label} CLI not found at ${job.cli}`
          : `${profile.label} CLI (${profile.command}) not found on PATH`,
      );
    }

    const toolName = (tool: string) => profile.mcpToolName(RUN_SERVER_NAME, tool);
    const tools = [
      ...(!job.runTools ? [] : access === "none" ? [toolName(RESULT_TOOL)] : [toolName("*")]),
      // An edit has the board's tools, as a Claude Code edit run allows `mcp__<board>`: its own server, or the user's
      // registration of it when the run has none.
      ...(edit ? [profile.mcpToolName(BRAND.id, "*")] : []),
    ];
    // The user's own MCP servers the run's rules name (a ticket import's): their entries go to session/new, and only the
    // tools the rules name are let through, write-looking ones refused (ADR 0022).
    const userServers = userMcpServers(job.input.tools, BRAND.id);
    const asNames = (rules: readonly string[] | undefined) =>
      (rules ?? []).flatMap((rule) => {
        const parts = mcpRuleOf(rule);
        return parts && parts.server !== BRAND.id ? [profile.mcpToolName(parts.server, parts.tool ?? "*")] : [];
      });
    const policy = runPolicy({
      access,
      cwd: job.cwd,
      readDirs: job.readDirs,
      tools: [...tools, ...asNames(job.input.tools)],
      deniedTools: asNames(job.input.deniedTools),
      ...(edit && profile.edit
        ? {
            edit: {
              offTools: profile.edit.offTools,
              isMcpTool: profile.calls.isMcpTool ?? (() => false),
              ...(profile.calls.mcpProxy ? { mcpProxy: profile.calls.mcpProxy.tool } : {}),
            },
          }
        : {}),
    });
    const judged = (call: unknown) => judgeCall(profile, policy, call);
    const refused = new Map<string, number>();

    const configDir = await mkdtemp(join(tmpdir(), acpDirPrefix("config")));
    let workDir: string | null = null;
    let conn: AcpConnection | null = null;
    let hook: (AcpHook & { revoke: () => void }) | null = null;
    try {
      if (profile.lockdownHook) {
        if (!job.mintHook) {
          throw new Error(
            `${profile.label}'s lockdown hook asks ${BRAND.name} about each call, and its run tools aren't available here`,
          );
        }
        hook = job.mintHook({ policy, shape: profile.calls });
      }
      // A read-only or no-tools run's own workspace is an empty folder: a checkout's own agent config (hooks that run
      // without asking) is never loaded, and the checkout is reached by absolute path, under the policy. An edit works
      // in its worktree, as a Claude Code edit run does.
      if (!edit) workDir = await mkdtemp(join(tmpdir(), acpDirPrefix("cwd")));
      const cwd = workDir ?? job.cwd;
      let userEntries: Array<Record<string, unknown>> = [];
      if (userServers.length > 0) {
        if (!profile.userMcpServers || !job.userHome) {
          throw new Error(`${profile.label} can't be given your own MCP servers here`);
        }
        userEntries = await profile.userMcpServers(job.userHome, userServers);
      }
      await profile.prepare({
        configDir,
        access,
        policy,
        hook: hook && { url: hook.url, token: hook.token },
        ...(job.userHome ? { userHome: job.userHome } : {}),
        ownBoard: edit && job.boardMcp ? job.boardMcp.url : null,
      });

      let sessionId: string | null = null;
      /** The model the session started on, for a run that names none. */
      let sessionModel: string | null = null;
      /** What the run's turns reported using, summed; null until one reports. */
      let used: TokenUsage | null = null;
      let turnText = "";
      /** The permission request the board last refused in this turn, which ended it. */
      let refusedInTurn: { request: ToolRequest; reason: string } | null = null;
      /** Set when a call the policy refuses ran anyway: the run's answer can't be trusted. */
      let breach: string | null = null;
      /** Why the hook couldn't run, the first time it couldn't: it fails every call, so it explains a failed run. */
      let hookBroken: string | null = null;
      /**
       * What became of each call: one the hook refused (the turn carries on) counts with the permission refusals; one
       * the policy refuses that completed all the same means the lockdown failed (a hook that didn't run, say), so the
       * agent is stopped and the run fails rather than hand on what it wrote.
       */
      const watchCall = (update: unknown) => {
        const status = field(update, "status");
        if (status === "failed" && profile.hookRefused?.(update)) {
          const { tool } = judged(update).request;
          refused.set(tool, (refused.get(tool) ?? 0) + 1);
        } else if (status === "failed" && !hookBroken && profile.hookBroken) {
          hookBroken = profile.hookBroken(update);
        } else if (status === "completed" && !breach) {
          const { request, verdict } = judged(update);
          if (!verdict.allow) {
            // An edit's changes stay in its worktree (and anything it pushed), so it says to check them, not that they're gone.
            breach = `${profile.label} ran ${request.tool} although this run refuses it (${verdict.reason}), so ${edit ? "the run was stopped: check what it changed in its worktree and branch before using it" : "its answer was thrown away"}`;
            conn?.close();
          }
        }
      };
      await job.beforeSpawn?.();
      // Stopped while that was asked (a start lease's renewal can take a while): the abort listener comes only after
      // the spawn, so it would miss it.
      if (signal?.aborted) throw abortReason(signal);
      conn = startAcp(exe, profile.args(configDir, access), {
        cwd,
        env: childEnvironment({
          ...job.env,
          GIT_TERMINAL_PROMPT: "0",
          ...profile.env?.(),
        }),
        onNotification: (method, params) => {
          if (method !== "session/update" || field(params, "sessionId") !== sessionId) return;
          const update = field(params, "update");
          const kind = field(update, "sessionUpdate");
          if (kind === "agent_message_chunk") {
            const text = field(field(update, "content"), "text");
            if (typeof text === "string") turnText += text;
          } else if (kind === "tool_call" || kind === "tool_call_update") watchCall(update);
        },
        onRequest: (method, params) => {
          if (method !== "session/request_permission") throw new AcpError(-32601, `${method} isn't offered`, method);
          const { request, verdict } = judged(field(params, "toolCall"));
          if (!verdict.allow) refusedInTurn = { request, reason: verdict.reason };
          return answerPermission(params, verdict, request, refused);
        },
      });
      const connection = conn;

      const work = async (): Promise<AgentOutcome> => {
        await connection.request("initialize", {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: { name: BRAND.id, version: "1" },
        });
        const board = edit ? job.boardMcp : undefined;
        const mcpServers: Array<Record<string, unknown>> = [
          ...(job.runTools
            ? [
                {
                  type: "http",
                  name: RUN_SERVER_NAME,
                  url: job.runTools.url,
                  // In a header, never in the URL, the argv or the environment.
                  headers: [{ name: "Authorization", value: `Bearer ${job.runTools.token}` }],
                },
              ]
            : []),
          // The board that started the run, under its own name: the user's registration of it is left out of the
          // run's config (AcpProfile.prepare), so this one is the one the agent reaches.
          ...(board
            ? [
                {
                  type: "http",
                  name: BRAND.id,
                  url: board.url,
                  headers: board.token ? [{ name: "Authorization", value: `Bearer ${board.token}` }] : [],
                },
              ]
            : []),
          ...userEntries,
        ];
        const session = await connection.request("session/new", {
          cwd,
          mcpServers,
          _meta: profile.sessionMeta(
            acpInstructions(job, toolName),
            mcpServers.map((server) => String(server.name)),
          ),
        });
        const id = field(session, "sessionId");
        if (typeof id !== "string" || !id) throw new Error(`${profile.label} started no session`);
        sessionId = id;
        const current = field(field(session, "models"), "currentModelId");
        if (typeof current === "string" && current) sessionModel = current;
        // An edit's conversation is kept: link it now, so the card shows it while the run is still going.
        if (edit) job.onSessionId?.(id);

        for (const step of profile.modelRequests(job.input.model, job.input.effort ?? null)) {
          try {
            await connection.request(step.method, {
              sessionId: id,
              ...step.params,
            });
          } catch (error) {
            if (!(error instanceof AcpError)) throw error;
            const what = step.method === "session/set_model" ? `model ${job.input.model ?? ""}` : "effort";
            return failed(`${what}: ${error.message}`);
          }
        }

        const prompt = async (text: string): Promise<string | null> => {
          turnText = "";
          refusedInTurn = null;
          const answer = await connection.request("session/prompt", {
            sessionId: id,
            prompt: [{ type: "text", text }],
          });
          // Every turn counts, the reminder's too, and a turn that ended early used what it used.
          const turn = acpTurnUsage(answer);
          if (turn) used = used ? addTokenUsage(used, turn) : turn;
          const stop = field(answer, "stopReason");
          if (stop !== "end_turn") return STOP_REASONS[String(stop)] ?? `its turn ended early (${String(stop)})`;
          // An answer handed in stands, whatever the reply says.
          return job.runTools?.result?.calls ? null : (profile.failureIn?.(turnText) ?? null);
        };

        let stopped = await prompt(job.prompt);
        let result = turnText.trim() || null;
        // A refused permission request ends an edit's turn; told why, it carries on (the hook's refusals don't end it).
        for (let again = 0; again < MAX_REFUSAL_REPROMPTS; again++) {
          const last = refusedInTurn;
          if (!edit || stopped || !last) break;
          stopped = await prompt(REFUSAL_REPROMPT(last.request, last.reason));
          result = turnText.trim() || result;
        }
        if (edit && !stopped && refusedInTurn) {
          return failed(`its turn kept ending on calls this run refuses (${refusedInTurn.request.tool})`, result);
        }
        const box = job.runTools?.result;
        if (!stopped && job.input.outputSchema && box && box.calls === 0) {
          // One more chance, in the same conversation, to hand in the answer it forgot.
          stopped = await prompt(RESULT_REMINDER(toolName(RESULT_TOOL)));
          result = turnText.trim() || result;
        }
        if (stopped) return failed(stopped, result);
        if (job.input.outputSchema) {
          if (!box || box.calls === 0) return failed(`it ended without handing in its answer (${RESULT_TOOL})`, result);
          return outcome({ ok: true, error: null, result, output: box.value });
        }
        if (result === null) return failed("no result returned");
        return outcome({ ok: true, error: null, result, output: undefined });
      };

      const notes = () =>
        [
          edit ? null : ACP_NOT_REOPENABLE(profile.label),
          refusalsLine(profile.label, refused),
          hookBroken ? `${profile.label}'s lockdown hook couldn't run, so its tool calls failed: ${hookBroken}` : null,
        ].filter((n): n is string => !!n);
      const outcome = (o: Pick<AgentOutcome, "ok" | "error" | "result" | "output">): AgentOutcome => ({
        ...o,
        // A run that isn't an edit has nothing to reopen: its conversation lives in the config folder removed below.
        sessionId: edit ? sessionId : null,
        costUsd: null,
        usage: used ? [{ model: job.input.model ?? sessionModel, tokens: used }] : [],
        notes: notes(),
      });
      const failed = (why: string, result: string | null = null) =>
        outcome({
          ok: false,
          error: clip(hookBroken ? `${why}; its lockdown hook couldn't run (${hookBroken})` : why),
          result,
          output: undefined,
        });

      return await bounded(job, profile.label, async () => {
        try {
          const done = await work();
          return breach ? failed(breach) : done;
        } catch (error) {
          if (breach) return failed(breach);
          if (!(error instanceof AcpExitError)) throw error;
          // Before a session it never started, which is the CLI failing to run; after, it stopped mid-run (a killed
          // agent exits 0), so the prompt never answered.
          const tail = error.stderr ? `: ${error.stderr.split(/\r?\n/).slice(-3).join(" ")}` : "";
          if (!sessionId)
            throw new Error(`${profile.label} exited with code ${error.code ?? "?"}${tail || ": no output"}`, {
              cause: error,
            });
          return failed(`${profile.label} ended before it answered${tail}`);
        }
      });
    } finally {
      hook?.revoke();
      if (conn) {
        conn.close();
        // Let it go before its folders are removed (Windows keeps a folder a live process works in). An edit's worktree
        // isn't one of them, and its config folder holds only links to the user's own setup, which rm doesn't follow.
        await Promise.race([conn.exited, new Promise((r) => setTimeout(r, 3000).unref())]);
      }
      await Promise.all(
        [configDir, workDir].flatMap((dir) => (dir ? [rm(dir, { recursive: true, force: true }).catch(() => {})] : [])),
      );
    }
  };
}

/** Rejects with the timeout or the abort, whichever comes first, else settles with the run. */
function bounded<T>(job: DriverRunJob, label: string, run: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`${label} didn't finish within ${formatDuration(job.timeoutMs)}`)),
      job.timeoutMs,
    );
    const aborted = () => reject(abortReason(job.signal!));
    job.signal?.addEventListener("abort", aborted, { once: true });
    run()
      .then(resolve, reject)
      .finally(() => {
        clearTimeout(timer);
        job.signal?.removeEventListener("abort", aborted);
      });
  });
}

const abortReason = (signal: AbortSignal): Error =>
  signal.reason instanceof Error ? signal.reason : new Error("The run was stopped");

/** The files a tool call names (`locations[].path`), resolved. */
function pathsOf(call: unknown): string[] {
  const locations = field(call, "locations");
  return Array.isArray(locations)
    ? locations.flatMap((l) => {
        const path = field(l, "path");
        return typeof path === "string" && path ? [resolvePath(path)] : [];
      })
    : [];
}

/**
 * A tool call (a permission request's `toolCall`, or an update) as the policy reads it, by the agent's call shape, and
 * the policy's verdict on it. Its name comes from the field the agent fills (toolNameOf), never from its free-text
 * title.
 */
export function judgeCall(
  profile: Pick<AcpProfile, "calls" | "toolNameOf">,
  policy: RunPolicy,
  call: unknown,
): { request: ToolRequest; verdict: Verdict } {
  const kind = field(call, "kind");
  const request = requestOf(profile.calls, {
    name: profile.toolNameOf(call),
    args: field(call, "rawInput") ?? field(call, "args"),
    kind: typeof kind === "string" ? kind : null,
    paths: pathsOf(call),
  });
  return { request, verdict: judge(policy, request) };
}

/**
 * The answer to a `session/request_permission`, given the policy's verdict on its call: the option of the kind the
 * verdict picks (allow once, or reject once), or a cancelled outcome when the agent offers none of that kind. Refusals
 * are counted by tool. A call with no name the agent vouches for is no tool the run has: judge() refuses it.
 */
export function answerPermission(
  params: unknown,
  verdict: Verdict,
  request: ToolRequest,
  refused: Map<string, number>,
): unknown {
  const { tool } = request;
  if (!verdict.allow) refused.set(tool, (refused.get(tool) ?? 0) + 1);
  const options = field(params, "options");
  // Once, not always: each call is judged on its own (the config folder that would keep an "always" is removed anyway).
  const kinds = verdict.allow ? ["allow_once", "allow_always"] : ["reject_once", "reject_always"];
  const offered = Array.isArray(options) ? options : [];
  const option = kinds.map((k) => offered.find((o) => field(o, "kind") === k)).find(Boolean);
  const optionId = field(option, "optionId");
  return typeof optionId === "string"
    ? { outcome: { outcome: "selected", optionId } }
    : { outcome: { outcome: "cancelled" } };
}

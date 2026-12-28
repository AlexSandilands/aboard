import { createHash, randomBytes } from "node:crypto";
import { BRAND, brandEnv, type PrRef } from "@repo/contracts";
import type { CallShape, RunPolicy } from "../integrations/agents/runPolicy.ts";

// The credentials of board-served run tools (docs/decisions/0013-board-served-run-tools.md). A headless run gets a
// random token bound to the run and its slices; `/mcp/run`, called with it, serves those slices' tools, each bound to its
// target, and nothing else. Tokens live only in memory, are kept by their hash, and are never logged.

/** The MCP server's name in a run's config: its tools reach the agent as `mcp__<name>__<tool>` in Claude Code. */
export const RUN_SERVER_NAME = `${BRAND.id}-run`;

/** The environment variable a CLI that reads the run's token from its environment (Codex) is given it in. */
export const RUN_TOKEN_ENV = brandEnv("RUN_TOKEN");

/**
 * The pull request a run reads: its title, files, diff and comments, and no other. `threadsAndIssues` adds its review
 * threads and its repository's issues, for another person's PR (Review PRs' other-people's-PRs source).
 * `people` are the logins whose comments the reviewer reads whatever access GitHub shows them to have, beside the PR's
 * author's: Review PRs' People list and the accounts Cortex posts under (reviewerPosts.ts).
 * `ownThreads` are the threads Cortex knows for Sail's own, by their first comment's id: the machine that reads them may
 * be signed in to GitHub as somebody else than Cortex posts as (its GitHub App, say).
 * `lastReviewed` is the head commit of this reviewer's own last round, which `sinceLastRound` reads the changes from; the
 * agent can't name another.
 */
export interface PrSlice extends PrRef {
  threadsAndIssues?: boolean;
  people?: readonly string[];
  ownThreads?: readonly number[];
  lastReviewed?: string;
}

/**
 * Some of the board's own tools, as `/mcp` serves them (descriptions, a runner's pass-through and refusals), filtered by
 * name: the run gets these and no others. Its writes to the board are recorded under `actor`, whatever the agent
 * passes (a start_task_session request is Sail's, as Task sessions runs it). With a
 * project, a tool that changes a task refuses one outside it, and the run-only `start_task_session` may be named.
 */
export interface BoardSlice {
  tools: readonly string[];
  projectId: string | null;
  actor: string;
  /**
   * On a machine, for a run Cortex sent it with no task (ADR 0032): the calls go to the server, which
   * knows the run and decides what it may do. This slice then only says which tools to show.
   */
  onServer?: boolean;
  /**
   * Only this machine's runs and sessions can be read (by its id on the board): a Dream run, which
   * reviews the runs on the machine it was sent to and no other's.
   */
  machineId?: string;
}

/** Pull requests and CI of the project's repositories: reads, and rerunning a failed CI run (ADR 0018). */
export interface HostSlice {
  projectId: string;
  /** As BoardSlice's: the server says which pull requests the project's tasks link, and this machine reads them. */
  onServer?: boolean;
}

/**
 * The run's own folder, for a run that gets no shell (mcp/workspaceTools.ts): listing, searching and git history
 * of `root`, and listing the extra folders it may read. Every path is checked to stay inside them.
 */
export interface WorkspaceSlice {
  /** The checkout or folder the run works on. */
  root: string;
  /** Folders outside it the run may also read (a task's screenshots). */
  readDirs: readonly string[];
  /**
   * git may use the repository the folder is only a part of (a project in a monorepo): for a run on input the user
   * trusts, which reads any file.
   */
  outerRepo?: boolean;
}

/** Where the result tool keeps the answer, for the driver to read once the run ends. */
export interface ResultBox {
  /** The last valid answer handed in; undefined until one is. */
  value: unknown;
  /** Valid answers handed in so far. */
  calls: number;
}

/**
 * The run's answer as a tool call (mcp/resultTool.ts), for a driver with no native output schema: `submit_result`,
 * whose input schema is the output schema. The board checks a call against it and keeps the last valid one in `box`.
 */
export interface ResultSlice {
  schema: object;
  box: ResultBox;
}

/**
 * A conversation driver's lockdown hook (integrations/acp/): the agent's PreToolUse hook asks `/mcp/run/hook` whether a
 * call may go ahead, and the board answers by this policy. A token with this slice answers nothing else.
 */
export interface HookSlice {
  policy: RunPolicy;
  /** How the agent's tools carry what the policy reads: the file a read names, a command line, a proxied MCP call. */
  shape: CallShape;
}

/**
 * What a run's tools reach, as slices it may combine: each one it has adds its tools, bound to its own target, and a
 * run with none gets no tools. A slice holds its target, so no tool takes one of its own beyond what the slice allows.
 */
export interface RunToolScope {
  pr?: PrSlice;
  board?: BoardSlice;
  host?: HostSlice;
  workspace?: WorkspaceSlice;
  result?: ResultSlice;
  hook?: HookSlice;
}

/** A live token's grant: what it may read, until when, and the reads its run has already made. */
export interface RunGrant extends RunToolScope {
  runId: string;
  expiresAt: number;
  /** Reads cached for the run's lifetime, so paging a large diff doesn't fetch every file again for each page. */
  cache: Map<string, Promise<unknown>>;
}

/**
 * A token lives no longer than this, whatever the run asked: a run that outlives it (it never should, its timeout is
 * shorter) loses its tools rather than keeping a credential alive.
 */
export const RUN_TOKEN_MAX_TTL_MS = 24 * 60 * 60_000 + 10 * 60_000;

export interface RunTokens {
  /** A new token for the run. `ttlMs` is capped at RUN_TOKEN_MAX_TTL_MS. */
  mint(runId: string, scope: RunToolScope, ttlMs: number): { token: string; revoke: () => void };
  /** The grant of a live token, or null for an unknown, revoked or expired one. */
  resolve(token: string): RunGrant | null;
  /** Revokes every token of the run. */
  revokeRun(runId: string): void;
  /** How many tokens are live, for tests. */
  size(): number;
}

const digest = (token: string) => createHash("sha256").update(token).digest("hex");

export function createRunTokens(deps: { now?: () => number } = {}): RunTokens {
  const now = deps.now ?? Date.now;
  const grants = new Map<string, RunGrant>();

  const sweep = () => {
    const at = now();
    for (const [key, grant] of grants) if (grant.expiresAt <= at) grants.delete(key);
  };

  return {
    mint(runId, scope, ttlMs) {
      if (scope.board?.tools.includes("start_task_session") && !scope.board.projectId) {
        throw new Error("start_task_session is bound to a project: a board slice without one can't name it");
      }
      // Both serve pr_files, pr_diff and pr_comments: one bound to its PR, the other taking one.
      if (scope.pr && scope.host) throw new Error("A run gets a pull request slice or a host slice, not both");
      sweep();
      const token = randomBytes(32).toString("base64url");
      const key = digest(token);
      const ttl = Math.min(Math.max(0, ttlMs), RUN_TOKEN_MAX_TTL_MS);
      grants.set(key, {
        ...scope,
        runId,
        expiresAt: now() + ttl,
        cache: new Map(),
      });
      return { token, revoke: () => grants.delete(key) };
    },
    resolve(token) {
      if (!token) return null;
      const key = digest(token);
      const grant = grants.get(key);
      if (!grant) return null;
      if (grant.expiresAt <= now()) {
        grants.delete(key);
        return null;
      }
      return grant;
    },
    revokeRun(runId) {
      for (const [key, grant] of grants) if (grant.runId === runId) grants.delete(key);
    },
    size() {
      sweep();
      return grants.size;
    },
  };
}

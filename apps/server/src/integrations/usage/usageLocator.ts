import { basename } from "node:path";
import type { AgentHarness } from "@repo/contracts";
import { claudeUsageFiles, findClaudeTranscript } from "./claudeUsage.ts";
import { codexUsageFile } from "./codexUsage.ts";
import { isFile, type UsageFile } from "./usageFiles.ts";

// Where each session's usage files are (docs/features/token-usage.md#the-sweep). Finding one can mean searching every
// Claude project folder or the whole Codex session tree, so the place found is remembered and checked with one stat
// next time; a session whose file can't be found anywhere (cleaned up, or on another machine) isn't searched for
// again until MISSING_TTL_MS has passed. The cheap look (the session's own folder, today's Codex folder) always runs,
// so a session that only now wrote its first line is found at once.

/** How long a session whose files weren't found is left before it is searched for again. */
export const MISSING_TTL_MS = 60 * 60_000;

export interface UsageLocator {
  /**
   * A session's usage files, [] when it has none here. `fresh` searches again even for a session lately not found:
   * for a link just made, or a run that just ended. `eager` searches again sooner than MISSING_TTL_MS, each time once as
   * long has passed as the session was already missing for: at once after the first miss, and hourly for one that is
   * long gone.
   */
  files(
    harness: AgentHarness,
    sessionId: string,
    cwd: string | null | undefined,
    options?: { fresh?: boolean; eager?: boolean },
  ): Promise<UsageFile[]>;
}

interface Finder {
  /** The session's main file: without `deep`, only where it is cheap to look. */
  find(sessionId: string, cwd: string | null | undefined, deep: boolean): Promise<string | null>;
  /** Every usage file of a session whose main file is `path`. */
  files(path: string, sessionId: string): Promise<UsageFile[]>;
}

export function createUsageLocator(
  dirs: { claudeDir: string; codexHome: string },
  now: () => number = Date.now,
): UsageLocator {
  const finders: Partial<Record<AgentHarness, Finder>> = {
    "claude-code": {
      find: (sessionId, cwd, deep) => findClaudeTranscript(dirs.claudeDir, sessionId, cwd, deep),
      files: claudeUsageFiles,
    },
    codex: {
      find: async (sessionId, _cwd, deep) =>
        (await codexUsageFile(dirs.codexHome, sessionId, { deep, now: new Date(now()) }))?.path ?? null,
      files: (path) => Promise.resolve([{ path, sourceFile: basename(path) }]),
    },
  };
  // Keyed by harness:sessionId. Both grow only with the sessions linked to tasks.
  const found = new Map<string, string>();
  const missing = new Map<string, { since: number; at: number }>();

  return {
    async files(harness, sessionId, cwd, options = {}) {
      const finder = finders[harness];
      if (!finder) return [];
      const key = `${harness}:${sessionId}`;
      let path = found.get(key) ?? null;
      // Moved (Codex archives a rollout) or cleaned up: search again.
      if (path && !(await isFile(path))) {
        found.delete(key);
        path = null;
      }
      path ??= await finder.find(sessionId, cwd, false);
      if (!path) {
        const missed = missing.get(key);
        const wait = missed && options.eager ? Math.min(missed.at - missed.since, MISSING_TTL_MS) : MISSING_TTL_MS;
        if (!options.fresh && missed && now() - missed.at < wait) return [];
        path = await finder.find(sessionId, cwd, true);
      }
      if (!path) {
        missing.set(key, { since: missing.get(key)?.since ?? now(), at: now() });
        return [];
      }
      missing.delete(key);
      found.set(key, path);
      return finder.files(path, sessionId);
    },
  };
}

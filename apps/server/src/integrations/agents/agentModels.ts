import { statSync } from "node:fs";
import { tmpdir } from "node:os";
import {
  AGENT_HARNESSES,
  AgentHarness,
  assertNever,
  type AgentModel,
  type AgentModels,
  type AgentModelsStatus,
  type AppSettings,
  CliEffort,
  harnessCliSetting,
} from "@repo/contracts";
import type { Services } from "../../services/types.ts";
import { claudeOutput, executableVersion, resolveExecutable, runClaude } from "./claudeCli.ts";
import { codexModelPages } from "./codexAppServer.ts";
import { type CacheRead, createSharedCache, type SharedCache } from "../staleCache.ts";
import { messageOf } from "../util.ts";
import type { TerminalHost } from "../terminal.ts";

// The models each CLI says it can run, for the pickers in Settings → Models. Each CLI is asked when its list is
// wanted, on a rescan and once after the board starts, and the answer is kept for a while. A scan that fails with no
// good list to fall back on, or on a rescan, gives an empty list with the reason, and the pickers still take a typed
// model. A failed answer is kept and served at once while the CLI is asked again behind it, at most once a minute, so a
// signed-out or hanging CLI doesn't hold up every listing. See docs/features/agent-sessions.md.

/** How long an answer counts as current. A CLI's model list changes with its releases, not by the minute. */
const CACHE_MS = 10 * 60_000;
/** How often a CLI whose last scan failed is asked again behind the failed answer. A rescan asks at once. */
const FAILED_RETRY_MS = 60_000;
/** Claude Code runs its SessionStart hooks before it answers, which can take a few seconds. */
const CLAUDE_SCAN_TIMEOUT_MS = 45_000;
const COPILOT_SCAN_TIMEOUT_MS = 15_000;
/** agy unpacks its bundled runtime before it answers. */
const ANTIGRAVITY_SCAN_TIMEOUT_MS = 30_000;
/** `codex app-server` answers in well under a second; this leaves room for a slow first start. */
const CODEX_SCAN_TIMEOUT_MS = 20_000;

const REQUEST_ID = "models";

/**
 * Claude Code's reply to one `initialize` control request, with no prompt sent, so nothing is billed. Over stream-json
 * the CLI answers it and ends when stdin does.
 */
export const CLAUDE_INITIALIZE_REQUEST = `${JSON.stringify({
  type: "control_request",
  request_id: REQUEST_ID,
  request: { subtype: "initialize" },
})}\n`;

/** The `--effort` levels a scanned model lists, without any this board doesn't know. */
const effortLevelsOf = (value: unknown): CliEffort[] | null => {
  if (!Array.isArray(value)) return null;
  const levels = value.flatMap((level) => {
    const parsed = CliEffort.safeParse(level);
    return parsed.success ? [parsed.data] : [];
  });
  return levels.length ? levels : null;
};

const textOf = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);

/**
 * The models in the `initialize` reply of `claude -p --input-format stream-json --output-format stream-json`: its
 * `control_response` line holds `response.models`. "default" is dropped, since a tier with no model already runs it.
 * Throws when there is no reply or it holds no models, so the scan reads as failed rather than empty.
 */
export function parseClaudeModels(stdout: string): { models: AgentModel[]; cliVersion: string | null } {
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.includes('"control_response"')) continue;
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      continue;
    }
    const reply = json as {
      response?: { subtype?: unknown; request_id?: unknown; response?: unknown; error?: unknown };
    };
    if (reply.response?.request_id !== REQUEST_ID) continue;
    if (reply.response.subtype !== "success") {
      throw new Error(`Claude Code refused the model list: ${textOf(reply.response.error) ?? "no reason given"}`);
    }
    const body = (reply.response.response ?? {}) as { models?: unknown; claude_code_version?: unknown };
    const models = (Array.isArray(body.models) ? body.models : []).flatMap((entry): AgentModel[] => {
      const model = entry as Record<string, unknown>;
      const value = textOf(model.value);
      if (!value || value === "default") return [];
      return [
        {
          value,
          label: textOf(model.displayName),
          description: textOf(model.description),
          effortLevels: model.supportsEffort === false ? [] : effortLevelsOf(model.supportedEffortLevels),
        },
      ];
    });
    if (!models.length) throw new Error("Claude Code listed no models");
    return { models, cliVersion: textOf(body.claude_code_version) };
  }
  throw new Error("Claude Code didn't answer the model request");
}

/**
 * The models `copilot help config` lists under its `model` setting: a line "`model`: …" and then one `- "id"` line per
 * model. Copilot lists no names or effort levels here. Throws when the list isn't found, e.g. after a change to the
 * help text, so that reads as a failed scan.
 */
export function parseCopilotModels(helpText: string): AgentModel[] {
  const lines = helpText.split(/\r?\n/);
  const start = lines.findIndex((line) => /^\s*`model`:/.test(line));
  const models: AgentModel[] = [];
  if (start >= 0) {
    for (const line of lines.slice(start + 1)) {
      const value = /^\s+-\s+"([^"]+)"\s*$/.exec(line)?.[1];
      if (!value) break;
      models.push({ value, label: null, description: null, effortLevels: null });
    }
  }
  if (!models.length) throw new Error("Copilot CLI's help doesn't list its models");
  return models;
}

/**
 * The models `agy models` prints: one `id<TAB>label` line each (agy 1.5.14), e.g.
 * `gemini-4-neon-high\tGemini 4 Neon (High)`. A line with no tab is an id alone; blank lines and repeats are skipped,
 * as is anything that isn't a model id `--model` could take. Throws when no model is listed, so that reads as a failed
 * scan. agy lists no effort levels per model.
 */
export function parseAntigravityModels(stdout: string): AgentModel[] {
  const seen = new Set<string>();
  const models: AgentModel[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const [id = "", ...rest] = line.split("\t");
    const value = id.trim();
    if (!/^[\w.:@/[\]-]+$/.test(value) || seen.has(value)) continue;
    seen.add(value);
    models.push({ value, label: textOf(rest.join("\t")), description: null, effortLevels: null });
  }
  if (!models.length) throw new Error("Antigravity listed no models");
  return models;
}

/**
 * The models in Codex's `model/list` pages (`codex app-server`): each entry's `model` is what `--model` takes, with its
 * `displayName`, `description`, `supportedReasoningEfforts` (levels this board doesn't know are left out),
 * `defaultReasoningEffort` and `isDefault`, the model Codex runs when none is given. Hidden models are left out, as
 * Codex's own picker leaves them out. Throws when no page lists a model, so that reads as a failed scan.
 */
export function parseCodexModels(pages: readonly unknown[]): AgentModel[] {
  const seen = new Set<string>();
  const models = pages.flatMap((page) => {
    const data = (page as { data?: unknown } | null)?.data;
    return (Array.isArray(data) ? data : []).flatMap((entry): AgentModel[] => {
      const model = (entry ?? {}) as Record<string, unknown>;
      const value = textOf(model.model) ?? textOf(model.id);
      if (!value || model.hidden === true || seen.has(value)) return [];
      seen.add(value);
      const efforts = Array.isArray(model.supportedReasoningEfforts)
        ? model.supportedReasoningEfforts.map((option) => (option as { reasoningEffort?: unknown })?.reasoningEffort)
        : null;
      const defaultEffort = CliEffort.safeParse(model.defaultReasoningEffort);
      return [
        {
          value,
          label: textOf(model.displayName),
          description: textOf(model.description),
          effortLevels: effortLevelsOf(efforts),
          ...(model.isDefault === true ? { isDefault: true } : {}),
          ...(defaultEffort.success ? { defaultEffort: defaultEffort.data } : {}),
        },
      ];
    });
  });
  if (!models.length) throw new Error("Codex listed no models");
  return models;
}

/** What a scan runs: replaced in tests so no CLI is started. */
export interface AgentModelProbes {
  /** The CLI's executable on this machine, or null. */
  resolve: (command: string) => string | null;
  version: (exe: string, label: string) => Promise<string>;
  /** Claude Code's stdout for the `initialize` request; throws when it can't run. */
  claudeInit: (exe: string, cwd: string) => Promise<string>;
  /** `copilot help config`'s stdout. */
  copilotHelp: (exe: string, cwd: string) => Promise<string>;
  /** Each `model/list` page's result from `codex app-server`. */
  codexModels: (exe: string, cwd: string) => Promise<readonly unknown[]>;
  /** `agy models`'s stdout. */
  antigravityModels: (exe: string, cwd: string) => Promise<string>;
  /** The executable's modified time, so a reinstalled CLI is asked again; null when it can't be read. */
  mtime: (exe: string) => number | null;
}

export interface AgentModelsService {
  /**
   * Each harness's models, reused for ten minutes; after that the old list is returned at once while the CLI is asked
   * again. After a failed scan, the last good list, or else the failure, is returned at once while the CLI is asked again
   * at most once a minute. `refresh` waits for a new scan.
   */
  status(refresh?: boolean): Promise<AgentModels>;
  /**
   * One harness's models, with the same cache, but waiting for a new scan rather than giving an expired list. After a
   * failed scan it gives that failure at once, as `status` does.
   */
  harness(harness: AgentHarness, refresh?: boolean): Promise<AgentModelsStatus>;
  /** Hears of no more changes: the board's store closes, and the lists may be the machine's. */
  close(): void;
}

/** Each CLI's last list, by harness and command. The stores of one runner share it, so a CLI is asked once for them all. */
export type AgentModelLists = SharedCache<AgentModelsStatus>;

const slotOf = (harness: AgentHarness, command: string): string => `${harness}\0${command}`;

export const createAgentModelLists = (now: () => number = Date.now): AgentModelLists =>
  createSharedCache((slot) => ({
    // agy unpacks a whole runtime on each start, so its list is kept until its binary changes or a rescan is asked for.
    ttlMs: slot.startsWith(slotOf("antigravity", "")) ? Number.POSITIVE_INFINITY : CACHE_MS,
    now,
    // A failed scan doesn't replace the last good list. It is kept beside it and served, rather than having every
    // ask wait on a CLI that keeps failing, while the scan is retried behind it.
    keep: (status) => status.error === null,
    retryFailedMs: FAILED_RETRY_MS,
  }));

export function createAgentModels(deps: {
  services: () => Pick<Services, "settings">;
  host: () => TerminalHost;
  probes?: Partial<AgentModelProbes>;
  now?: () => number;
  /** A scan run behind a served list found something else. */
  onChange?: () => void;
  /** Shared with the machine's other stores, on a runner; this one's own unless set. */
  lists?: AgentModelLists;
}): AgentModelsService {
  const now = deps.now ?? Date.now;
  const lists = deps.lists ?? createAgentModelLists(now);
  const close = deps.onChange ? lists.onChange(deps.onChange) : () => {};
  const probes: AgentModelProbes = {
    resolve: (command) => {
      const h = deps.host();
      return resolveExecutable(command, h.env, h.platform);
    },
    version: executableVersion,
    claudeInit: (exe, cwd) =>
      runClaude({
        cli: exe,
        cwd,
        prompt: CLAUDE_INITIALIZE_REQUEST,
        args: ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"],
        timeoutMs: CLAUDE_SCAN_TIMEOUT_MS,
      }),
    copilotHelp: (exe, cwd) =>
      claudeOutput(exe, ["help", "config"], { timeoutMs: COPILOT_SCAN_TIMEOUT_MS, cwd, label: "Copilot CLI" }),
    codexModels: (exe, cwd) => codexModelPages(exe, { cwd, timeoutMs: CODEX_SCAN_TIMEOUT_MS }),
    antigravityModels: (exe, cwd) =>
      claudeOutput(exe, ["models"], { timeoutMs: ANTIGRAVITY_SCAN_TIMEOUT_MS, cwd, label: "Antigravity" }),
    mtime: (exe) => {
      try {
        return statSync(exe).mtimeMs;
      } catch {
        return null;
      }
    },
    ...deps.probes,
  };

  const scan = async (harness: AgentHarness, configured: string | null): Promise<AgentModelsStatus> => {
    const label = AGENT_HARNESSES[harness].label;
    const command = configured ?? AGENT_HARNESSES[harness].cli;
    const none = { harness, models: [], cliVersion: null, scannedAt: null };
    const exe = probes.resolve(command);
    if (!exe) return { ...none, error: configured ? `Not found at ${configured}` : `${command} isn't on PATH` };
    const cliVersion = await probes.version(exe, label).catch(() => null);
    const found = (models: AgentModel[]): AgentModelsStatus => ({
      harness,
      models,
      cliVersion,
      scannedAt: new Date(now()).toISOString(),
      error: null,
    });
    try {
      switch (harness) {
        case "claude-code": {
          const claude = parseClaudeModels(await probes.claudeInit(exe, tmpdir()));
          return { ...found(claude.models), cliVersion: claude.cliVersion ?? cliVersion };
        }
        case "codex":
          return found(parseCodexModels(await probes.codexModels(exe, tmpdir())));
        case "copilot-cli":
          return found(parseCopilotModels(await probes.copilotHelp(exe, tmpdir())));
        case "antigravity":
          return found(parseAntigravityModels(await probes.antigravityModels(exe, tmpdir())));
        default:
          return assertNever(harness, "harness");
      }
    } catch (error) {
      return { ...none, cliVersion, error: messageOf(error).slice(0, 200) };
    }
  };

  /**
   * Kept by the CLI it came from, so a changed path rescans. The command is part of the key too, since a CLI that isn't
   * found resolves to nothing whatever path is set, and its kept failure would otherwise be served for a new path.
   */
  const statusOf = (harness: AgentHarness, settings: AppSettings, read: CacheRead): Promise<AgentModelsStatus> => {
    const configured = harnessCliSetting(settings, harness);
    const command = configured ?? AGENT_HARNESSES[harness].cli;
    const exe = probes.resolve(command);
    const key = JSON.stringify([command, exe, exe ? probes.mtime(exe) : null]);
    return lists.read(slotOf(harness, command), key, read, () => scan(harness, configured));
  };

  return {
    async status(refresh = false) {
      const settings = deps.services().settings.get();
      const read = refresh ? "refresh" : "stale";
      const harnesses = await Promise.all(AgentHarness.options.map((harness) => statusOf(harness, settings, read)));
      return { harnesses };
    },
    harness: (harness, refresh = false) =>
      statusOf(harness, deps.services().settings.get(), refresh ? "refresh" : "current"),
    close,
  };
}

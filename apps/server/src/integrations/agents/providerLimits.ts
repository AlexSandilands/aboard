import { tmpdir } from "node:os";
import {
  AGENT_HARNESSES,
  type AgentHarness,
  assertNever,
  harnessCliSetting,
  limitProviders,
  PROVIDER_LIMITS_CACHE_MS,
  PROVIDER_LIMITS_REFRESH_MS,
  type AppSettings,
  type LimitWindow,
  type LimitWindowKind,
  type ProviderLimits,
  type ProviderLimitsResponse,
} from "@repo/contracts";
import type { Services } from "../../services/types.ts";
import { resolveExecutable, runCli } from "./claudeCli.ts";
import { CodexRpcError, codexRateLimits } from "./codexAppServer.ts";
import type { TerminalHost } from "../terminal.ts";
import { messageOf } from "../util.ts";

// Each provider's plan limits, read from its own CLI on this machine through what the CLI documents for its own
// clients (docs/features/plan-limits.md): `agy usage --json`, Codex's app-server `account/rateLimits/read`, and Claude
// Code's `get_usage` control request. Never a login's token or a provider's private endpoint. Read when asked (the Stats
// page), kept for five minutes, and read again on Refresh at most once a minute.

/** How long one CLI gets to answer. */
const READ_TIMEOUT_MS = 20_000;

/** What reading runs: replaced in tests so no CLI is started. */
export interface ProviderLimitProbes {
  /** The CLI's executable on this machine, or null. */
  resolve: (command: string) => string | null;
  /** `agy usage --json`, run to its end. */
  agyUsage: (exe: string) => Promise<{ code: number | null; stdout: string; stderr: string }>;
  /** `account/rateLimits/read`'s result; rejects with CodexRpcError when Codex answers an error. */
  codexRateLimits: (exe: string) => Promise<unknown>;
  /** Claude Code's stdout for the `get_usage` control request. */
  claudeUsage: (exe: string) => Promise<string>;
}

/** Claude Code answers one `get_usage` control request with no prompt sent, so nothing is billed, and ends with stdin. */
const CLAUDE_GET_USAGE_REQUEST = `${JSON.stringify({
  type: "control_request",
  request_id: "limits",
  request: { subtype: "get_usage" },
})}\n`;

export const defaultProviderLimitProbes = (host: () => TerminalHost): ProviderLimitProbes => ({
  resolve: (command) => {
    const h = host();
    return resolveExecutable(command, h.env, h.platform);
  },
  agyUsage: (exe) =>
    runCli(exe, ["usage", "--json"], { cwd: tmpdir(), timeoutMs: READ_TIMEOUT_MS, label: "Antigravity" }),
  codexRateLimits: (exe) => codexRateLimits(exe, { cwd: tmpdir(), timeoutMs: READ_TIMEOUT_MS }),
  claudeUsage: async (exe) => {
    const out = await runCli(
      exe,
      [
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        // Only the account's quota is wanted: no MCP servers, and not the project's settings, hooks or slash commands.
        // The user's own settings stay, since that is where sign-in can live.
        "--strict-mcp-config",
        "--setting-sources",
        "user",
        "--disable-slash-commands",
        "--no-session-persistence",
      ],
      { cwd: tmpdir(), input: CLAUDE_GET_USAGE_REQUEST, timeoutMs: READ_TIMEOUT_MS },
    );
    if (!out.stdout.trim()) {
      throw new Error(`Claude Code exited with code ${out.code}: ${out.stderr.trim().slice(0, 200) || "no output"}`);
    }
    return out.stdout;
  },
});

// ---- Mapping each CLI's answer ----

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
const finite = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
/** Clamped to 0..100, to one decimal place. */
const percent = (value: number) => Math.round(Math.min(100, Math.max(0, value)) * 10) / 10;

/** An ISO time from a date string or epoch seconds; null for none, a bad one, or the Unix epoch (not started). */
function isoTime(value: unknown): string | null {
  const ms = typeof value === "number" ? value * 1000 : typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
}

const window = (w: Partial<LimitWindow> & Pick<LimitWindow, "id" | "kind" | "label" | "usedPercent">): LimitWindow => ({
  group: null,
  resetsAt: null,
  note: null,
  ...w,
  usedPercent: percent(w.usedPercent),
});

const KIND_ORDER: Record<LimitWindowKind, number> = { session: 0, weekly: 1, monthly: 2, other: 3 };

/** Groups in the order the CLI gave them, and within each the 5-hour window first, then the week, the month. */
export function orderWindows(windows: readonly LimitWindow[]): LimitWindow[] {
  const groups = [...new Set(windows.map((w) => w.group))];
  return windows
    .map((w, i) => ({ w, i }))
    .sort(
      (a, b) =>
        groups.indexOf(a.w.group) - groups.indexOf(b.w.group) ||
        KIND_ORDER[a.w.kind] - KIND_ORDER[b.w.kind] ||
        a.i - b.i,
    )
    .map(({ w }) => w);
}

type Read = Pick<ProviderLimits, "status" | "message" | "windows">;
const ok = (windows: LimitWindow[]): Read => ({ status: "ok", message: null, windows: orderWindows(windows) });
const not = (status: Exclude<ProviderLimits["status"], "ok">, message: string): Read => ({
  status,
  message,
  windows: [],
});

/** The first agy that has `agy usage`. */
export const AGY_USAGE_MIN_VERSION = "1.5.22";
const AGY_WINDOWS: Record<string, { kind: LimitWindowKind; label: string }> = {
  "5h": { kind: "session", label: "5-hour" },
  weekly: { kind: "weekly", label: "Weekly" },
};

/** `agy usage --json` (fixture limits/agy-usage.json): each model group's buckets, as the fraction left. */
export function antigravityLimits(out: { code: number | null; stdout: string; stderr: string }): Read {
  if (out.code !== 0) {
    if (/unexpected argument "?usage|unknown (sub)?command/i.test(out.stderr)) {
      return not("outdated", `This agy can't report its quota. Update it to ${AGY_USAGE_MIN_VERSION} or later.`);
    }
    if (/sign in|log ?in|not authenticated/i.test(out.stderr)) {
      return not("signedOut", "Antigravity isn't signed in. Run agy and sign in with Google, then Refresh.");
    }
    return not(
      "error",
      `agy usage failed: ${out.stderr.trim().split(/\r?\n/).at(-1)?.slice(0, 200) || `exit ${out.code}`}`,
    );
  }
  let json: Record<string, unknown> | null = null;
  try {
    json = record(JSON.parse(out.stdout));
  } catch {
    // Handled below.
  }
  const groups = record(record(json?.command)?.data)?.groups;
  if (json?.status !== "SUCCESS" || !Array.isArray(groups)) return not("error", "agy usage gave no quota.");
  const windows = groups.flatMap((g) => {
    const group = record(g);
    const name = typeof group?.name === "string" && group.name.trim() ? group.name.trim() : "Antigravity";
    return (Array.isArray(group?.buckets) ? group.buckets : []).flatMap((b) => {
      const bucket = record(b);
      const left = finite(bucket?.remaining_fraction);
      if (!bucket || left === null || typeof bucket.id !== "string") return [];
      const known = AGY_WINDOWS[String(bucket.window)];
      return [
        window({
          id: bucket.id,
          kind: known?.kind ?? "other",
          label: known?.label ?? (typeof bucket.name === "string" ? bucket.name : bucket.id),
          group: name,
          usedPercent: (1 - left) * 100,
          // An untouched bucket resets at the Unix epoch: its window hasn't started.
          resetsAt: isoTime(bucket.reset_time),
        }),
      ];
    });
  });
  return windows.length ? ok(windows) : not("error", "agy usage gave no quota.");
}

const SESSION_MINS = 5 * 60;
const WEEK_MINS = 7 * 24 * 60;
const MONTH_MINS = 28 * 24 * 60;

/**
 * `account/rateLimits/read` (fixture limits/codex-rate-limits.json). `primary` and `secondary` are positions, not
 * lengths: their `windowDurationMins` says which (Free and Go plans have a monthly primary). Limits named for one
 * model are left out; the `codex` one is the plan's.
 */
export function codexLimits(result: unknown): Read {
  const body = record(result);
  const snapshot = record(record(body?.rateLimitsByLimitId)?.codex) ?? record(body?.rateLimits);
  if (!snapshot) return not("error", "Codex reported no rate limits.");
  const monthlyPlan = snapshot.planType === "free" || snapshot.planType === "go";
  const windows: LimitWindow[] = [];
  for (const [id, fallback] of [
    ["primary", monthlyPlan ? MONTH_MINS : SESSION_MINS],
    ["secondary", WEEK_MINS],
  ] as const) {
    const w = record(snapshot[id]);
    const used = finite(w?.usedPercent);
    if (!w || used === null) continue;
    const mins = finite(w.windowDurationMins) ?? fallback;
    const kind: LimitWindowKind = mins >= MONTH_MINS ? "monthly" : mins >= WEEK_MINS ? "weekly" : "session";
    const label =
      kind === "session"
        ? mins === SESSION_MINS
          ? "5-hour"
          : `${Math.round(mins / 60)}-hour`
        : kind === "weekly"
          ? "Weekly"
          : "Monthly";
    windows.push(window({ id, kind, label, usedPercent: used, resetsAt: isoTime(w.resetsAt) }));
  }
  const individual = record(snapshot.individualLimit);
  const left = finite(individual?.remainingPercent);
  if (individual && left !== null) {
    windows.push(
      window({
        id: "individual",
        kind: "monthly",
        label: "Monthly credits",
        usedPercent: 100 - left,
        resetsAt: isoTime(individual.resetsAt),
      }),
    );
  }
  return windows.length ? ok(windows) : not("unsupported", "Codex reports no limits for this plan.");
}

/** What a failed `account/rateLimits/read` means. */
export function codexLimitsFailure(error: unknown): Read {
  if (error instanceof CodexRpcError) {
    if (/auth|sign ?in|log ?in/i.test(error.reason)) {
      return not("signedOut", "Codex isn't signed in. Run codex login, then Refresh.");
    }
    // The method isn't there: a Codex from before app-server could read rate limits.
    if (error.code === -32601) return not("outdated", "This Codex can't report its rate limits. Update it.");
  }
  return not("error", messageOf(error).slice(0, 200));
}

/** Money in minor units, as Claude Code's `spend` gives it: "$12.40". */
function money(value: unknown): string | null {
  const m = record(value);
  const amount = finite(m?.amount_minor);
  const exponent = finite(m?.exponent);
  if (amount === null || exponent === null || typeof m?.currency !== "string") return null;
  const n = amount / 10 ** exponent;
  try {
    return new Intl.NumberFormat("en", { style: "currency", currency: m.currency }).format(n);
  } catch {
    return `${n.toFixed(exponent)} ${m.currency}`;
  }
}

/**
 * Claude Code's `get_usage` answer (fixtures limits/claude-get-usage*.json): percentages 0 to 100 for the 5-hour and
 * weekly windows, a weekly window per model with its own allowance (`model_scoped`), and extra usage when it is on. A
 * 5-hour window that is null hasn't started.
 */
export function claudeLimits(stdout: string): Read {
  let answer: Record<string, unknown> | null = null;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.includes("control_response")) continue;
    try {
      const message = record(JSON.parse(line));
      const response = record(message?.response);
      if (message?.type !== "control_response" || response?.request_id !== "limits") continue;
      if (response.subtype !== "success") {
        const error = typeof response.error === "string" ? response.error : "";
        return /unknown|unsupported|not supported/i.test(error)
          ? not("outdated", "This Claude Code can't report its usage limits. Update it.")
          : not("error", `Claude Code couldn't report its limits${error ? `: ${error.slice(0, 200)}` : ""}.`);
      }
      answer = record(response.response);
    } catch {
      // Not a protocol line.
    }
  }
  if (!answer) return not("outdated", "This Claude Code didn't answer for its usage limits. Update it.");
  const limits = record(answer.rate_limits);
  if (answer.rate_limits_available !== true || !limits) {
    return answer.subscription_type
      ? not("unsupported", "Claude Code reports no usage limits for this plan.")
      : not("signedOut", "No Claude subscription is signed in (an API key has no plan limits). Run claude and /login.");
  }
  const windows: LimitWindow[] = [];
  const week = record(limits.seven_day);
  const weekUsed = finite(week?.utilization);
  const hours = record(limits.five_hour);
  const hoursUsed = finite(hours?.utilization);
  if (hoursUsed !== null || weekUsed !== null) {
    windows.push(
      window({
        id: "five_hour",
        kind: "session",
        label: "5-hour",
        usedPercent: hoursUsed ?? 0,
        resetsAt: isoTime(hours?.resets_at),
      }),
    );
  }
  if (weekUsed !== null) {
    windows.push(
      window({
        id: "seven_day",
        kind: "weekly",
        label: "Weekly",
        usedPercent: weekUsed,
        resetsAt: isoTime(week?.resets_at),
      }),
    );
  }
  for (const entry of Array.isArray(limits.model_scoped) ? limits.model_scoped : []) {
    const scoped = record(entry);
    const used = finite(scoped?.utilization);
    if (!scoped || used === null || typeof scoped.display_name !== "string") continue;
    windows.push(
      window({
        id: `seven_day_${scoped.display_name.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`,
        kind: "weekly",
        label: `Weekly ${scoped.display_name}`,
        usedPercent: used,
        resetsAt: isoTime(scoped.resets_at),
      }),
    );
  }
  const spend = record(limits.spend);
  const extra = record(limits.extra_usage);
  if (spend?.enabled === true || extra?.is_enabled === true) {
    const used = money(spend?.used);
    const cap = money(spend?.limit);
    const usedMinor = finite(record(spend?.used)?.amount_minor);
    const capMinor = finite(record(spend?.limit)?.amount_minor);
    const share =
      usedMinor !== null && capMinor
        ? (usedMinor / capMinor) * 100
        : (finite(spend?.percent) ?? finite(extra?.utilization));
    if (share !== null) {
      windows.push(
        window({
          id: "extra_usage",
          kind: "monthly",
          label: "Extra usage",
          usedPercent: share,
          note: used && cap ? `${used} of ${cap}` : used,
        }),
      );
    }
  }
  return windows.length ? ok(windows) : not("unsupported", "Claude Code reports no usage limits for this plan.");
}

// ---- The service ----

export interface ProviderLimitsService {
  /**
   * Every enabled provider's limits, in the Providers page's order. A read is kept for five minutes; `refresh` reads
   * again unless the last refresh was under a minute ago. A read still running is joined, never started twice.
   */
  read(opts?: { refresh?: boolean }): Promise<ProviderLimitsResponse>;
  /** The sandbox's stand-in (/api/demo): answered instead of reading the CLIs; null reads them again. */
  demo(providers: ProviderLimits[] | null): void;
}

export function createProviderLimits(deps: {
  services: () => Pick<Services, "settings">;
  probes: ProviderLimitProbes;
  now?: () => number;
}): ProviderLimitsService {
  const now = deps.now ?? Date.now;
  const { probes } = deps;

  const readOne = async (provider: AgentHarness, settings: AppSettings): Promise<Read> => {
    if (provider === "copilot-cli") {
      return not("unsupported", "Copilot CLI doesn't report its quota, so there is nothing to show.");
    }
    const configured = harnessCliSetting(settings, provider);
    const command = configured ?? AGENT_HARNESSES[provider].cli;
    const exe = probes.resolve(command);
    if (!exe) return not("error", configured ? `Not found at ${configured}.` : `${command} isn't on PATH.`);
    try {
      switch (provider) {
        case "antigravity":
          return antigravityLimits(await probes.agyUsage(exe));
        case "codex":
          return codexLimits(await probes.codexRateLimits(exe));
        case "claude-code":
          return claudeLimits(await probes.claudeUsage(exe));
        default:
          return assertNever(provider, "provider");
      }
    } catch (error) {
      return provider === "codex" ? codexLimitsFailure(error) : not("error", messageOf(error).slice(0, 200));
    }
  };

  interface Entry {
    /** The CLI it was read from, so a changed path reads again. */
    key: string;
    at: number;
    result: Promise<ProviderLimits>;
    pending: boolean;
  }
  const cache = new Map<AgentHarness, Entry>();
  let lastRefresh = -Infinity;
  let demo: ProviderLimits[] | null = null;

  const limitsOf = (provider: AgentHarness, settings: AppSettings, refresh: boolean): Promise<ProviderLimits> => {
    const key = harnessCliSetting(settings, provider) ?? "";
    const hit = cache.get(provider);
    if (hit?.key === key && (hit.pending || (!refresh && now() - hit.at < PROVIDER_LIMITS_CACHE_MS))) return hit.result;
    const entry: Entry = {
      key,
      at: now(),
      pending: true,
      result: readOne(provider, settings).then((read) => ({
        provider,
        ...read,
        checkedAt: new Date(now()).toISOString(),
      })),
    };
    cache.set(provider, entry);
    void entry.result.finally(() => {
      entry.pending = false;
      entry.at = now();
    });
    return entry.result;
  };

  return {
    async read({ refresh = false } = {}) {
      const settings = deps.services().settings.get();
      const enabled = limitProviders(settings);
      const refreshing = refresh && now() - lastRefresh >= PROVIDER_LIMITS_REFRESH_MS;
      if (refreshing) lastRefresh = now();
      const providers = demo
        ? demo.map((p) => (refreshing ? { ...p, checkedAt: new Date(now()).toISOString() } : p))
        : await Promise.all(enabled.map((p) => limitsOf(p, settings, refreshing)));
      const after = lastRefresh + PROVIDER_LIMITS_REFRESH_MS;
      return { providers, refreshAfter: after > now() ? new Date(after).toISOString() : null };
    },
    demo(providers) {
      demo = providers;
    },
  };
}

import { z } from "zod";
import { AgentHarness } from "./agentSessions.ts";
import { providersOn } from "./providers.ts";

// How much of each provider's subscription quota is left, read from its own CLI on this machine
// (docs/features/plan-limits.md). Percentages are of the window's allowance used, 0 to 100.

/** How long a window runs: a 5-hour session, a week, a month, or one the CLI names some other way. */
export const LimitWindowKind = z.enum(["session", "weekly", "monthly", "other"]);
export type LimitWindowKind = z.infer<typeof LimitWindowKind>;

export const LimitWindow = z.object({
  /** Stable within the provider: `five_hour`, `seven_day`, `gemini-5h`. */
  id: z.string(),
  kind: LimitWindowKind,
  /** "5-hour", "Weekly", "Weekly Fable", "Extra usage". */
  label: z.string(),
  /** The models that share it, when a provider meters groups apart (Antigravity's "Gemini Models"). */
  group: z.string().nullable(),
  usedPercent: z.number().min(0).max(100),
  /** When it starts over; null when it hasn't started (nothing used in it yet) or the CLI doesn't say. */
  resetsAt: z.string().nullable(),
  /** One more fact about it, such as what extra usage has cost. */
  note: z.string().nullable(),
});
export type LimitWindow = z.infer<typeof LimitWindow>;

/**
 * - `ok`: read; `windows` has what the CLI reported.
 * - `signedOut`: the CLI has no login to read limits for.
 * - `unsupported`: there is nothing to read (Copilot CLI, an API key, a plan with no limits).
 * - `outdated`: the CLI is too old to report its limits.
 * - `error`: it couldn't be read this time (a timeout, an error the CLI gave).
 */
export const ProviderLimitsStatus = z.enum(["ok", "signedOut", "unsupported", "outdated", "error"]);
export type ProviderLimitsStatus = z.infer<typeof ProviderLimitsStatus>;

export const ProviderLimits = z.object({
  provider: AgentHarness,
  status: ProviderLimitsStatus,
  /** Why it isn't `ok`, and what to do about it; null when it is. */
  message: z.string().nullable(),
  checkedAt: z.string(),
  windows: z.array(LimitWindow),
});
export type ProviderLimits = z.infer<typeof ProviderLimits>;

/** GET /api/provider-limits: every enabled provider, in the Providers page's order. */
export const ProviderLimitsResponse = z.object({
  providers: z.array(ProviderLimits),
  /** When Refresh may read again; null when it may now. */
  refreshAfter: z.string().nullable(),
});
export type ProviderLimitsResponse = z.infer<typeof ProviderLimitsResponse>;

/** How long a read is reused before the next one reads again. */
export const PROVIDER_LIMITS_CACHE_MS = 5 * 60_000;
/** Refresh reads again at most this often. */
export const PROVIDER_LIMITS_REFRESH_MS = 60_000;

/**
 * The providers whose limits are read: every agent CLI switched on in Settings → Providers, in the page's order.
 * The server reads these and the Stats page lists them, so the two agree on what a section with nothing enabled is.
 */
export const limitProviders = (settings: {
  providers: ReadonlyArray<{ id: string; enabled: boolean }>;
}): AgentHarness[] =>
  providersOn(settings).flatMap((id) => {
    const harness = AgentHarness.safeParse(id);
    return harness.success ? [harness.data] : [];
  });

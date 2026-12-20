import { z } from "zod";
import { AgentHarness } from "../providers/agentSessions.ts";
import { AgentModels } from "../providers/agentModels.ts";
import { ProviderLimitsResponse } from "../providers/providerLimits.ts";
import { ProviderId, ProvidersStatus } from "../providers/providers.ts";

// What Cortex asks each connected machine of its agent CLIs (docs/features/plan-limits.md, docs/features/fleet.md):
// what is installed there and how it is set up, the models each lists and the plan limits each reports. Cortex has no
// CLIs of its own, so Settings › Agents › Providers and Stats › Plan limits show these, one machine at a time. Cortex
// keeps the last answer of each, so a machine that is offline still shows what it last said, and when.

/** `POST`: a `MachineProvidersRequest`, answered with a `MachineProviderReport`. */
export const FLEET_PROVIDERS_PATH = "/fleet/providers";

/**
 * The parts of a report, each read on the machine on its own:
 * - `providers`: every provider as detected there (CLI path, version, MCP registration, T3 Code, models count);
 * - `models`: the models each CLI lists, for the model pickers;
 * - `limits`: each enabled provider's plan limits, which starts each CLI, so it is read only when Stats asks;
 * - `userMcp`: the MCP servers the user set up in each enabled CLI.
 */
export const ProviderReportPart = z.enum(["providers", "models", "limits", "userMcp"]);
export type ProviderReportPart = z.infer<typeof ProviderReportPart>;

/**
 * How long a stored part is served before the machine is asked again: as long as the machine's own cache of it, so
 * asking sooner would only read that cache.
 */
export const PROVIDER_REPORT_FRESH_MS: Record<ProviderReportPart, number> = {
  providers: 60_000,
  models: 10 * 60_000,
  limits: 5 * 60_000,
  userMcp: 60_000,
};

/** The parts read when a machine connects. Not its limits: they start each CLI, so they wait until Stats opens. */
export const PARTS_ON_CONNECT: readonly ProviderReportPart[] = ["providers", "models", "userMcp"];

export const MachineProvidersRequest = z.object({
  parts: z.array(ProviderReportPart).min(1),
  /** Skips the machine's caches: Rescan. */
  refresh: z.boolean().default(false),
});
export type MachineProvidersRequest = z.infer<typeof MachineProvidersRequest>;

/** The MCP servers the user set up in each enabled CLI there, by the names tool rules use; null when it can't say. */
export const UserMcpServersReport = z.partialRecord(AgentHarness, z.array(z.string()).nullable());
export type UserMcpServersReport = z.infer<typeof UserMcpServersReport>;

/** One part as read: its answer, or why it couldn't be read. Either way, when. */
const reportPart = <T extends z.ZodType>(value: T) =>
  z.union([
    z.object({ ok: z.literal(true), value, readAt: z.string() }),
    z.object({ ok: z.literal(false), error: z.string(), readAt: z.string() }),
  ]);

export const ProvidersReportPart = reportPart(ProvidersStatus);
export const ModelsReportPart = reportPart(AgentModels);
export const LimitsReportPart = reportPart(ProviderLimitsResponse);
export const UserMcpReportPart = reportPart(UserMcpServersReport);

/** A machine's answer, and what Cortex keeps of it: each part asked for, each read or failed on its own. */
export const MachineProviderReport = z.object({
  providers: ProvidersReportPart.optional(),
  models: ModelsReportPart.optional(),
  limits: LimitsReportPart.optional(),
  userMcp: UserMcpReportPart.optional(),
});
export type MachineProviderReport = z.infer<typeof MachineProviderReport>;

/** A part as it is stored, whichever part it is. */
export type StoredReportPart = NonNullable<MachineProviderReport[ProviderReportPart]>;

/**
 * Where a machine stands for its report:
 * - `live`: it answered just now, or its stored report is fresh enough to serve;
 * - `offline`: the server counts it as disconnected, so it wasn't asked;
 * - `unanswered`: it was asked and didn't answer (`error` says why);
 * - `needsUpdate`: it runs a version that can't say.
 */
export const MachineReportState = z.enum(["live", "offline", "unanswered", "needsUpdate"]);
export type MachineReportState = z.infer<typeof MachineReportState>;

/**
 * CLI paths set for a machine from the board, by provider: a path, or null where the board cleared it, so that one runs
 * its name on PATH there. A provider not listed keeps whatever the machine itself has.
 */
export const MachineCliPaths = z.partialRecord(ProviderId, z.string().nullable());
export type MachineCliPaths = z.infer<typeof MachineCliPaths>;

/** One machine in `GET /api/fleet/providers`. */
export const MachineProviders = z.object({
  machine: z.object({ id: z.string(), instanceId: z.string(), name: z.string() }),
  state: MachineReportState,
  /** Why it didn't answer, for `unanswered` and `needsUpdate`; null otherwise. */
  error: z.string().nullable(),
  /** When it was last heard from, for an offline one. */
  lastSeenAt: z.string().nullable(),
  /** Its CLI paths as set from here. */
  cliPaths: MachineCliPaths,
  /** The newest of each part asked for: just read, or as last stored. A part never read is absent. */
  report: MachineProviderReport,
});
export type MachineProviders = z.infer<typeof MachineProviders>;

/** `GET /api/fleet/providers?parts=…&machine=…`: every machine (or the one asked), in the Fleet's order. */
export const MachineProvidersResponse = z.object({ machines: z.array(MachineProviders) });
export type MachineProvidersResponse = z.infer<typeof MachineProvidersResponse>;

/** `GET /api/fleet/providers`' query. `parts` is comma-separated. */
export const MachineProvidersQuery = z.object({
  parts: z
    .string()
    .optional()
    .transform((s, ctx) => {
      if (!s) return [...PARTS_ON_CONNECT];
      const parts = z.array(ProviderReportPart).min(1).safeParse(s.split(","));
      if (parts.success) return parts.data;
      ctx.addIssue({ code: "custom", message: `parts is a list of ${ProviderReportPart.options.join(", ")}` });
      return z.NEVER;
    }),
  machine: z.string().optional(),
});

/** `POST /api/fleet/providers/rescan`: reads every connected machine again, or the one named. */
export const RescanMachineProvidersInput = z.object({
  machineId: z.string().optional(),
  parts: z.array(ProviderReportPart).min(1).optional(),
});
export type RescanMachineProvidersInput = z.infer<typeof RescanMachineProvidersInput>;

/** `PUT /api/fleet/:id/cli-path`: where one provider's CLI is on that machine; null or blank looks it up on PATH. */
export const SetMachineCliPathInput = z.object({
  provider: ProviderId,
  path: z
    .string()
    .trim()
    .nullable()
    .transform((p) => p || null),
});
export type SetMachineCliPathInput = z.infer<typeof SetMachineCliPathInput>;

/** The newest `readAt` of a report's parts; null for one with none. */
export function reportReadAt(report: MachineProviderReport): string | null {
  let newest: string | null = null;
  for (const part of ProviderReportPart.options) {
    const at = report[part]?.readAt;
    if (at && (!newest || at > newest)) newest = at;
  }
  return newest;
}

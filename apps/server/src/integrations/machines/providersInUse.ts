import { ModelChoice, RunnerChoice, configuredProviders, type AutomationInUse, type ProviderId } from "@repo/contracts";
import type { Services } from "../../services/types.ts";

// Which providers a machine's readiness checks look at (docs/features/remote-machines.md#ready-for): the board's
// settings and every agent automation switched on at the board or a project, as configuredProviders reads them.

/** Each agent automation on at the board or in a project, with its model choice and runner there. */
function automationsInUse(services: Services): AutomationInUse[] {
  const autopilot = services.autopilot;
  const definitions = new Map(autopilot.automations().map((a) => [a.key, a]));
  const scopes: Array<[kind: "board" | "project", id: string | null]> = [
    ["board", null],
    ...services.projects.list().map((p): ["project", string] => ["project", p.id]),
  ];
  const out: AutomationInUse[] = [];
  for (const [kind, id] of scopes) {
    for (const entry of autopilot.scope(kind, id)) {
      const automation = definitions.get(entry.automation);
      if (!entry.enabled || !automation?.needsAgent) continue;
      const field = automation.fields.find((f) => f.kind === "model");
      if (field?.kind !== "model" || !field.operation) continue;
      out.push({
        operation: field.operation,
        choice: ModelChoice.safeParse(entry.effectiveConfig.modelChoice).data ?? null,
        ...(field.needs ? { needs: field.needs } : {}),
        runner: RunnerChoice.safeParse(entry.effectiveConfig.runner).data ?? null,
      });
    }
  }
  return out;
}

/** Reused this long: every poll of a machine asks, and it reads every project's Autopilot scope. */
const REUSE_MS = 5_000;
const recent = new WeakMap<Services, { at: number; value: ProviderId[] }>();

/** The providers worth checking on a machine, in the user's Providers order. */
export function providersInUse(services: Services, now: number = Date.now()): ProviderId[] {
  const hit = recent.get(services);
  if (hit && now - hit.at < REUSE_MS) return hit.value;
  const value = configuredProviders(services.settings.get(), automationsInUse(services));
  recent.set(services, { at: now, value });
  return value;
}

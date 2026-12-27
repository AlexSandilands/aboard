import {
  INHERIT,
  ModelChoice,
  RunnerChoice,
  configuredProviders,
  customAutomationKey,
  type AutomationInUse,
  type ProviderId,
} from "@repo/contracts";
import type { Services } from "../../services/types.ts";
import { automationMcp } from "./userMcp.ts";

// Which providers a machine's readiness checks look at (docs/features/fleet.md#ready-for): the board's
// settings and every agent automation switched on at the board or a project, as configuredProviders reads them.

/** Each agent automation on at the board or in a project, with its model choice and runner there. */
function automationsInUse(services: Services): AutomationInUse[] {
  const sail = services.sail;
  const definitions = new Map(sail.automations().map((a) => [a.key, a]));
  const scopes: Array<[kind: "board" | "project", id: string | null]> = [
    ["board", null],
    ...services.projects.list().map((p): ["project", string] => ["project", p.id]),
  ];
  // A custom automation's own model, which applies while its Model setting inherits.
  const actionModels = new Map(
    services.customAutomations
      .list()
      .map((a) => [customAutomationKey(a.id), a.action.kind === "agent" ? a.action.model : undefined]),
  );
  const out: AutomationInUse[] = [];
  for (const [kind, id] of scopes) {
    for (const entry of sail.scope(kind, id)) {
      const automation = definitions.get(entry.automation);
      if (!entry.enabled || !automation?.needsAgent) continue;
      const field = automation.fields.find((f) => f.kind === "model");
      if (field?.kind !== "model" || !field.operation) continue;
      const set = ModelChoice.safeParse(entry.effectiveConfig.modelChoice).data ?? INHERIT;
      out.push({
        operation: field.operation,
        choice: set === INHERIT ? (actionModels.get(entry.automation) ?? null) : set,
        ...(field.needs ? { needs: field.needs } : {}),
        mcp: automationMcp(services, entry.automation),
        runner: RunnerChoice.safeParse(entry.effectiveConfig.runner).data ?? null,
      });
    }
  }
  return out;
}

/** Reused this long: every poll of a machine asks, and it reads every project's Sail scope. */
const REUSE_MS = 5_000;
const recent = new WeakMap<Services, { at: number; providers: string; value: ProviderId[] }>();

/** The providers worth checking on a machine, in the Providers page's order. */
export function providersInUse(services: Services, now: number = Date.now()): ProviderId[] {
  const settings = services.settings.get();
  // Switching one on or off counts at once: the page that did it asks again right after.
  const providers = settings.providers.map((p) => `${p.id}:${p.enabled}`).join();
  const hit = recent.get(services);
  if (hit && hit.providers === providers && now - hit.at < REUSE_MS) return hit.value;
  const value = configuredProviders(settings, automationsInUse(services));
  recent.set(services, { at: now, providers, value });
  return value;
}

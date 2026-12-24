import {
  BRAND,
  customAllowedTools,
  customAutomationId,
  mcpListOver,
  mcpServersIn,
  ModelChoice,
  resolveOperationChoice,
  userMcpProviders,
  userMcpServers,
  type AgentHarness,
  type McpProviderChoice,
  type UserMcp,
} from "@repo/contracts";
import type { Services } from "../../services/types.ts";
import type { FleetIntegration } from "./index.ts";

// The user's own MCP servers on each machine, as its CLIs last listed them (a machine's `userMcp` report): which machine
// and provider have the ones a ticket system or an automation names (ADR 0022).

/** What a machine said a provider's CLI lists; null when it hasn't said. */
export function userMcpOn(services: Services, machineId: string, provider: AgentHarness): readonly string[] | null {
  const listed = services.fleet.report(machineId).userMcp;
  return listed?.ok ? (listed.value[provider] ?? null) : null;
}

/** The servers a custom automation's tools name, and the provider and model picked for it; null when they name none. */
function namedBy(
  services: Services,
  automation: string,
): { servers: string[]; picked: AgentHarness | undefined; model: ModelChoice | undefined } | null {
  const id = customAutomationId(automation);
  const action = id ? services.customAutomations.list().find((a) => a.id === id)?.action : undefined;
  if (action?.kind !== "agent") return null;
  const servers = userMcpServers(customAllowedTools(action), BRAND.id);
  return servers.length > 0 ? { servers, picked: action.mcpProvider, model: action.model } : null;
}

/** The providers that can run one using the user's own MCP servers and work on the machine, as far as it has said. */
export const readyMcpProviders = (
  services: Services,
  fleet: Partial<Pick<FleetIntegration, "waitFor">>,
  machineId: string,
): AgentHarness[] =>
  userMcpProviders(services.settings.get(), ["userMcp"]).filter(
    (provider) => !fleet.waitFor?.(machineId, null, [provider]),
  );

/**
 * The providers an automation whose tools name the user's own MCP servers can run on in a project, in the Providers
 * page's order: the one picked for it, or the one its model is typed for, as the resolver has it
 * (`resolveOperationModel`), else any that can. Null for one that names none.
 */
export function mcpProvidersFor(services: Services, automation: string, projectId: string): AgentHarness[] | null {
  const named = namedBy(services, automation);
  if (!named) return null;
  if (named.picked) return [named.picked];
  const settings = services.settings.get();
  const chosen = services.sail.scope("project", projectId).find((e) => e.automation === automation)?.effectiveConfig;
  const typed = resolveOperationChoice(
    "customDetached",
    { automation: [ModelChoice.safeParse(chosen?.modelChoice).data, named.model] },
    settings,
  ).explicit?.provider;
  const able = userMcpProviders(settings, ["userMcp"]);
  return typed ? able.filter((p) => p === typed) : able;
}

/**
 * How well each machine suits an automation whose tools name the user's own MCP servers, lowest first: by the first
 * provider that has them there, in the Providers page's order, then by the first that hasn't said. Only a provider that
 * `works` there counts, as one signed out would fail the run; a machine left with none has no rank. Null for an
 * automation that names none. A preference only: a run also finds servers its project's own files name, which no machine
 * lists.
 */
export function mcpRankOf(
  services: Services,
  automation: string,
  projectId: string,
  works: (machineId: string, provider: AgentHarness) => boolean,
): ((machineId: string) => number | null) | null {
  const named = namedBy(services, automation);
  if (!named) return null;
  const providers = mcpProvidersFor(services, automation, projectId) ?? [];
  return (machineId) => {
    // The one the machine would run it on, too (mcpProviderOf, with `readyMcpProviders`): its load only tells machines
    // of one rank apart.
    const has = providers.map((provider) =>
      works(machineId, provider) ? mcpServersIn(userMcpOn(services, machineId, provider), named.servers) : "lacks",
    );
    const first = has.indexOf("all");
    if (first !== -1) return first;
    const unsure = has.indexOf("unknown");
    return unsure === -1 ? null : has.length + unsure;
  };
}

/** The same for the resolver, whichever machine it runs on: what any of them has. Empty for one that names none. */
export function automationMcp(
  services: Services,
  automation: string,
): { mcpProvider?: McpProviderChoice; userMcp?: UserMcp } {
  const named = namedBy(services, automation);
  if (!named) return {};
  if (named.picked) return { mcpProvider: { provider: named.picked, where: "set on this automation" } };
  const lists: Partial<Record<AgentHarness, readonly string[] | null>> = {};
  for (const provider of userMcpProviders(services.settings.get(), ["userMcp"])) {
    lists[provider] = mcpListOver(
      services.fleet.list().map((m) => userMcpOn(services, m.id, provider)),
      named.servers,
    );
  }
  return { userMcp: { servers: named.servers, lists } };
}

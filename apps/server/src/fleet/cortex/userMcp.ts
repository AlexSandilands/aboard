import {
  BRAND,
  customAllowedTools,
  customAutomationId,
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

/**
 * How well a machine suits an automation whose tools name the user's own MCP servers: 0 with a provider that has them,
 * 1 when it hasn't said, 2 when it said it lacks them. Null for an automation that names none. A preference only: a
 * run also finds servers its project's own files name, which no machine lists. A model typed for one provider runs only
 * there, as the resolver has it (`resolveOperationModel`).
 */
export function mcpRankOf(
  services: Services,
  automation: string,
  projectId: string,
): ((machineId: string) => 0 | 1 | 2) | null {
  const named = namedBy(services, automation);
  if (!named) return null;
  const settings = services.settings.get();
  const chosen = services.sail.scope("project", projectId).find((e) => e.automation === automation)?.effectiveConfig;
  const typed = resolveOperationChoice(
    "customDetached",
    { automation: [ModelChoice.safeParse(chosen?.modelChoice).data, named.model] },
    settings,
  ).explicit?.provider;
  const able = userMcpProviders(settings, ["userMcp"]);
  const providers = named.picked ? [named.picked] : typed ? able.filter((p) => p === typed) : able;
  return (machineId) => {
    const has = new Set(
      providers.map((provider) => mcpServersIn(userMcpOn(services, machineId, provider), named.servers)),
    );
    return has.has("all") ? 0 : has.has("unknown") ? 1 : 2;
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
    const said = services.fleet.list().map((m) => userMcpOn(services, m.id, provider));
    // One machine that has them all is enough; one that hasn't said leaves it open.
    lists[provider] =
      said.find((list) => mcpServersIn(list, named.servers) === "all") ??
      (said.length === 0 || said.includes(null) ? null : said[0]);
  }
  return { userMcp: { servers: named.servers, lists } };
}

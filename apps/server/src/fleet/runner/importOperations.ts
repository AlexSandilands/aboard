import { tmpdir } from "node:os";
import {
  BRAND,
  IMPORT_SUMMARISE_OPERATION,
  IMPORT_TICKET_OPERATION,
  userMcpServers,
  type AgentHarness,
  type MachineImport,
} from "@repo/contracts";
import {
  listConnectedMcpServers,
  runImportAgent,
  writeToolDenyRules,
  type ClaudeMcpListing,
} from "../../integrations/agents/headlessImport.ts";
import type { HeadlessExecutor } from "../../integrations/agents/headlessExecutor.ts";
import { mcpServerKey, notInstalled } from "../../integrations/agents/userMcp.ts";
import { messageOf, type Logger } from "../../integrations/util.ts";
import type { AgentRunner } from "./agentOperation.ts";
import { defineOperation, type MachineOperation } from "./operations.ts";

// A ticket import and a GitHub issue's summary on this machine (docs/features/issue-import.md#on-a-machine): Cortex
// writes the prompt and picks the provider and model; this machine runs its own CLI, through its own MCP servers for a
// ticket, and answers what the agent returned with what it used. Which servers a ticket run may use, and the write-
// looking tools denied on them, are worked out here: they are this machine's.

/** `claude mcp list` health-checks every server, which takes seconds; its answer is kept this long. */
const SERVERS_TTL_MS = 5 * 60_000;

export interface ImportOperationDeps {
  /** The headless executor every agent run goes through, or a runner of the caller's own (tests). */
  agent: HeadlessExecutor | AgentRunner;
  /** This machine's own path to the provider's CLI, if one is set. */
  cliFor: (provider: AgentHarness) => string | null;
  /** Claude Code's servers; a plain list stands for both every listed one and the connected ones. */
  listClaudeMcp?: (cli: string | null, cwd: string) => Promise<string[] | ClaudeMcpListing>;
  /** The MCP servers in another provider's CLI (listUserMcpServers), or null when it can't say. */
  userMcpServers: (provider: AgentHarness, cli: string | null) => Promise<string[] | null>;
  log?: Logger;
}

export function importOperations(deps: ImportOperationDeps): MachineOperation[] {
  const log = deps.log ?? console;
  const listClaude = deps.listClaudeMcp ?? listConnectedMcpServers;
  /** Kept by the CLI it came from: one set since lists its own servers. */
  let listing: { at: number; cli: string | null; list: Promise<ClaudeMcpListing> } | null = null;

  /**
   * Claude Code's MCP servers, every one it lists and the connected ones, or none when the CLI can't list them. Imports
   * that start together share one listing, and a failed or empty one isn't kept, so the next import asks again.
   */
  const claudeServers = (cli: string | null): Promise<ClaudeMcpListing> => {
    if (listing?.cli === cli && Date.now() - listing.at < SERVERS_TTL_MS) return listing.list;
    const entry = {
      at: Date.now(),
      cli,
      list: listClaude(cli, tmpdir())
        .then((list): ClaudeMcpListing => (Array.isArray(list) ? { all: list, connected: list } : list))
        .catch((error: unknown): ClaudeMcpListing => {
          log.warn(`[import] couldn't list Claude Code's MCP servers: ${messageOf(error)}`);
          return { all: [], connected: [] };
        })
        .then((list) => {
          if (list.all.length === 0 && listing === entry) listing = null;
          return list;
        }),
    };
    listing = entry;
    return entry.list;
  };

  const ticket = defineOperation({
    spec: IMPORT_TICKET_OPERATION,
    async run({ args, signal }): Promise<MachineImport> {
      const { provider, system } = args;
      const cli = deps.cliFor(provider);
      // The board never installs a server: one the tools name that the provider doesn't list refuses, saying so. A list
      // it couldn't read refuses nothing here: Claude Code and Antigravity go ahead and say what they found, and Codex's
      // driver refuses a read-only run it can't switch the other servers off for (codexArgs).
      // Claude Code's one `claude mcp list` (it starts every server to check it) gives both: its connected servers are
      // what the deny rules cover and what the run can use. An empty or failed listing says nothing. Elsewhere, the
      // servers the provider's own list has.
      const claude = provider === "claude-code" ? await claudeServers(cli) : null;
      // `claude mcp list` prints a server as it was named ("claude.ai Atlassian"); tool rules name it as a key
      // (`claude_ai_Atlassian`).
      const installed = claude
        ? claude.all.length > 0
          ? claude.all.map(mcpServerKey)
          : null
        : await deps.userMcpServers(provider, cli);
      const missing = installed
        ? userMcpServers(system.importTools, BRAND.id).filter((n) => !installed.includes(n))
        : [];
      if (missing.length > 0) throw new Error(notInstalled(missing[0]!, provider));
      const servers = claude ? claude.connected : (installed ?? []);
      const { output, usage, costUsd } = await runImportAgent(
        { agent: deps.agent, cliFor: deps.cliFor },
        {
          kind: "ticket",
          provider,
          model: args.model,
          effort: args.effort,
          budgetUsd: args.budgetUsd,
          prompt: args.prompt,
          importTools: system.importTools,
          denyTools: writeToolDenyRules(servers, system.importTools),
          ...(installed ? { mcpServers: installed } : {}),
          signal,
        },
      );
      return { answer: output, usage, costUsd };
    },
  });

  const summarise = defineOperation({
    spec: IMPORT_SUMMARISE_OPERATION,
    async run({ args, signal }): Promise<MachineImport> {
      const { output, usage, costUsd } = await runImportAgent(
        { agent: deps.agent, cliFor: deps.cliFor },
        {
          kind: "summary",
          provider: args.provider,
          model: args.model,
          effort: args.effort,
          budgetUsd: args.budgetUsd,
          prompt: args.prompt,
          importTools: [],
          denyTools: [],
          signal,
        },
      );
      return { answer: output, usage, costUsd };
    },
  });

  return [ticket, summarise] as MachineOperation[];
}

import { join } from "node:path";
import type { Config } from "../config.ts";
import { newReadinessChecks, type ReadinessChecks } from "../fleet/runner/readiness.ts";
import { createSkillFolders, type SkillFolders } from "../services/skillSync.ts";
import type { UsageDirs } from "../services/usage.ts";
import { createAgentModelLists, type AgentModelLists } from "./agents/agentModels.ts";
import {
  createSessionStatusReader,
  shareSessionReads,
  systemProcessProbe,
  type SessionStatusReader,
} from "./agents/agentSessions.ts";
import { createProviderChecks, type ProviderChecks } from "./agents/providers.ts";
import type { IntegrationOverrides } from "./deps.ts";
import { createGathering, createSharedTimers, createTurns, type SharedTimers, type Turns } from "./sharing.ts";
import { createT3Reads, type T3Reads } from "./t3/t3.ts";
import { createUsageLocator, type UsageLocator } from "./usage/usageLocator.ts";

// What a server reads of the computer it is on: its T3 Code, sessions, transcripts, agent CLIs and skills. A runner has a
// store for each board of its server, all on one computer, so they are given one of these between them and each thing is
// read once however many boards there are (docs/features/fleet.md#one-machine-many-boards). It holds only what is true of
// the computer: which threads, sessions and projects are a board's stays with its store, which picks its own out of an answer.

/** How long the first board that asks about its links waits for the others: long for them, and nothing to a status. */
const LINK_ASKS_WITHIN_MS = 100;

export interface MachineReads {
  /** The stores' polls of one kind run in the same turn, so that they join one read. */
  timers: SharedTimers;
  /** Before a board's question about its links is answered: the boards that ask at about the same time join one read. */
  linkAsks: () => Promise<void>;
  t3: T3Reads;
  sessions: SessionStatusReader;
  usageLocator: UsageLocator;
  /** Only one board's usage sweep reads transcripts at a time. */
  usageTurns: Turns;
  modelLists: AgentModelLists;
  providerChecks: ProviderChecks;
  /** The user's MCP servers as a CLI last listed them, by provider, CLI and folder. */
  userMcpLists: Map<string, { at: number; list: Promise<string[] | null> }>;
  readiness: ReadinessChecks;
  skills: SkillFolders;
}

type ReadsConfig = Pick<Config, "t3Home" | "userHome" | "sessionDirs"> & Partial<Pick<Config, "harnessHomes">>;

/** Where Claude Code and Codex keep their transcripts, which usage is read from. */
export const usageDirsOf = (config: ReadsConfig): UsageDirs => ({
  claudeDir: config.sessionDirs.claudeDir,
  codexHome: config.harnessHomes?.codex ?? join(config.userHome, ".codex"),
});

export function createMachineReads(config: ReadsConfig, overrides: IntegrationOverrides = {}): MachineReads {
  const { now } = overrides;
  return {
    timers: createSharedTimers(),
    linkAsks: createGathering(LINK_ASKS_WITHIN_MS),
    t3: createT3Reads(config.t3Home, overrides.fetch ?? ((input, init) => fetch(input, init))),
    sessions: shareSessionReads(
      createSessionStatusReader({
        dirs: config.sessionDirs,
        probe: overrides.processProbe ?? systemProcessProbe,
        ...(overrides.log ? { log: overrides.log } : {}),
      }),
    ),
    usageLocator: createUsageLocator(usageDirsOf(config), now ? () => now().getTime() : Date.now),
    usageTurns: createTurns(),
    modelLists: createAgentModelLists(),
    providerChecks: createProviderChecks(),
    userMcpLists: new Map(),
    readiness: newReadinessChecks(),
    skills: createSkillFolders(),
  };
}

import type { z } from "zod";

// What a command is (docs/features/cli.md, ADR 0061). Each is defined once, in the files beside this one: the CLI's
// arguments, help and completion, what Cortex takes and the MCP tools are all made from that.

/**
 * Who may run it at once. Cortex decides, for every way in.
 *
 * - `anyone`: the owner and their agents.
 * - `agentAsks`: the owner. An agent's waits for the owner's yes on the board.
 * - `alwaysAsks`: nobody. It can't be taken back, or lets somebody in, so the owner's own waits for the yes too.
 */
export type CommandRight = "anyone" | "agentAsks" | "alwaysAsks";

/** Where a tool's text differs: an agent on a machine names files there, and one that calls Cortex itself can't. */
export interface McpPlace {
  onMachine: boolean;
}

/** The command as an MCP tool. */
export interface CommandTool<I extends z.ZodRawShape> {
  name: string;
  title: string;
  /** Written for an agent (docs/features/mcp.md#writing-tool-descriptions). */
  description: (place: McpPlace) => string;
  /** The arguments' descriptions for an agent, where they differ by place. The arguments are the command's own. */
  input?: (place: McpPlace) => I;
  /** Who it is offered to: coding agents, and the apps the owner talks to. */
  agents: boolean;
  apps: boolean;
}

/** How the CLI takes an argument, where its name alone doesn't say. */
export interface CommandFlag {
  /** The flag, without the dashes; the argument's name in kebab case unless set. */
  name?: string;
  short?: string;
  /** What a value stands for in help: `<name>`. */
  value?: string;
  /** What help says of it, where the argument's description is written for an agent. */
  about?: string;
  /** Not taken by the CLI: only an MCP client says it. */
  hidden?: true;
  /** Paths of files on this computer, which the CLI reads and sends along. */
  files?: true;
}

export interface Command<Name extends string = string, I extends z.ZodRawShape = z.ZodRawShape> {
  /** The words that run it: `boards archive`. */
  name: Name;
  group: CommandGroup;
  /** One line, starting with a verb. */
  summary: string;
  /** More about it, for its own help: paragraphs. */
  details?: string;
  /** Other words somebody may look for it by. */
  keywords?: readonly string[];
  examples?: ReadonlyArray<{ run: string; does: string }>;
  input: I;
  /** The arguments given by their place, in order. The last one takes every word left when it is a list. */
  positionals?: ReadonlyArray<keyof I & string>;
  flags?: Partial<Record<keyof I & string, CommandFlag>>;
  /**
   * - `cortex`: Cortex runs it.
   * - `cli`: the CLI does, on this computer: it is about its own profiles, or this computer.
   */
  runs: "cortex" | "cli";
  right: CommandRight;
  /** Changes something, so it is kept in the record. */
  changes: boolean;
  /**
   * Which board it is for. `task`: the one that has the task in `task`, else the one named. `one`: the one named, else
   * the default. `none`: it is about the server.
   */
  board: "none" | "one" | "task";
  /** Offered by the CLI. */
  cli: boolean;
  /** Offered over MCP; null when it isn't. */
  mcp: CommandTool<I> | null;
}

/** The groups in the order help lists them. */
export const COMMAND_GROUPS = {
  start: "Sign-in and finding your way",
  tasks: "Tasks and plans",
  boards: "Boards",
  backup: "Backups",
  sail: "Sail",
  cortex: "Cortex",
  app: "The desktop app on this computer",
} as const;
export type CommandGroup = keyof typeof COMMAND_GROUPS;

type Defaults = "runs" | "right" | "changes" | "board" | "cli" | "mcp" | "input";

/** A command, which reads something and is on the CLI alone unless it says otherwise. */
export function command<const Name extends string, I extends z.ZodRawShape = Record<string, never>>(
  spec: Omit<Command<Name, I>, Defaults> & Partial<Pick<Command<Name, I>, Defaults>>,
): Command<Name, I> {
  return {
    runs: "cortex",
    right: "anyone",
    changes: false,
    board: "none",
    cli: true,
    mcp: null,
    input: {} as I,
    ...spec,
  };
}

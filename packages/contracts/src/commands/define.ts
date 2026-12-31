import type { z } from "zod";
import type { ApiErrorCode } from "../schemas.ts";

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

/** Whom a tool's text is for, where that makes a difference. */
export interface McpPlace {
  /** An agent on a machine names files and sessions there, and one that calls Cortex itself can't. */
  onMachine: boolean;
  /** An app the owner talks to, not an agent at work in a repository. */
  app: boolean;
}

/**
 * When a tool is there at all.
 *
 * - `mayApprove`: the owner's app, or an agent on a machine whose agents may pass on the owner's yes (ADR 0056).
 * - `withoutFiles`: the caller reads no files Cortex names, so it is given an image itself.
 * - `severalBoards`: the server has more than one board, and the caller reaches them all.
 * - `agentThreads`: Let agents start threads is on. Without it the tool isn't listed, and says so when it is called.
 */
export type ToolCondition = "mayApprove" | "withoutFiles" | "severalBoards" | "agentThreads";

/** The command as an MCP tool. */
export interface CommandTool {
  name: string;
  title: string;
  /** Written for an agent (docs/features/mcp.md#writing-tool-descriptions). */
  description: (place: McpPlace) => string;
  /**
   * The tool's arguments, where they are fewer than the command's or read otherwise by place. Every one of them is an
   * argument of the command.
   */
  input?: (place: McpPlace) => z.ZodRawShape;
  /** What a refusal with this code ends with: what to do next. */
  hints?: Partial<Record<ApiErrorCode, string>>;
  /**
   * Coding agents, in their list of tools. `unlisted`: used too seldom to cost every agent its definition. It isn't in
   * the list, but answers when it is called, and a Sail run that names it is offered it.
   */
  agents: boolean | "unlisted";
  /** The apps the owner talks to (ADR 0035). Not offered to them means refused to them. */
  apps: boolean;
  only?: ToolCondition;
  /** An app asks the owner before it calls this: it can't be taken back, lets work start, or changes a setting. */
  askFirst?: true;
  /** Reaches past the board, to the repository's host. */
  outside?: true;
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
  /** The CLI can't do without it, though the tool can, which takes others that are hidden here. */
  needed?: true;
  /** Not taken by the CLI: only an MCP client says it. */
  hidden?: true;
  /** Paths of image files on this computer, which the CLI reads and sends along. */
  files?: true;
  /** Another flag that takes the path of a text file on this computer, whose text becomes this argument. */
  file?: string;
  /**
   * The git remote of the folder the CLI runs in, which it fills in when nothing typed names a project. Not typed
   * itself.
   */
  folder?: true;
  /**
   * The path of one file on this computer, however large, which the CLI sends ahead in parts (`COMMAND_FILES_PATH`). The
   * argument is then the id it was given there.
   */
  upload?: true;
  /**
   * Where to save the file the command gives. The CLI does that, and Cortex doesn't hear of it. `true`: it is `file` in
   * its data. `download`: it is fetched from the run once that is done (`commandFilePath`), however large.
   */
  saveTo?: true | "download";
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
  /** The least it takes. Its action may ask for more, by what it is given (`right` in the server's `CommandAction`). */
  right: CommandRight;
  /**
   * A change of a setting the user said yes to in their conversation with an agent, which that agent may pass on where the
   * machine it is on is let to (ADR 0056). Only for `agentAsks`, and never when its action asks for more.
   */
  spokenYes?: true;
  /** Changes something, so it is kept in the record. One that only reads is kept there when it waits for a yes. */
  changes: boolean;
  /**
   * Which board it is for. `task`: the one that has the task in `task`, else the one named. `one`: the one named, else
   * the default. `none`: it is about the server.
   */
  board: "none" | "one" | "task";
  /** Offered by the CLI. */
  cli: boolean;
  /** Offered over MCP; null when it isn't. */
  mcp: CommandTool | null;
}

/** The groups in the order help lists them. */
export const COMMAND_GROUPS = {
  start: "Sign-in and finding your way",
  look: "The board and its projects",
  machines: "Machines",
  devices: "Devices, keys and passkeys",
  tasks: "Tasks",
  plans: "Plans and epics",
  reviews: "Links, reviews and sessions",
  automations: "Automations, suggestions and skills",
  boards: "Boards",
  backup: "Backups",
  sail: "Sail",
  settings: "Settings, models and accounts",
  insight: "Notifications, stats and usage",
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

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Readable } from "node:stream";
import type { CommandArgs, CommandName, CommandQuestion, CommandRight, Requester } from "@repo/contracts";
import type { PassedOnCall, ToolContext } from "../mcp/shared.ts";
import type { Services } from "../services/types.ts";

// What a command does on Cortex (docs/features/cli.md, ADR 0061). The list of commands is in contracts; each has its
// action here, which returns data, and the text made from that. MCP tools and the CLI run the same one.

export interface CommandCaller {
  /** Whether an agent's rights apply to it. */
  agent: boolean;
  /** Who the Logbook and the record name: "claude-code on engine". */
  name: string;
  requester: Requester;
  /** The credential it came with; null for a caller that needed none (`local` sign-in). */
  deviceId: string | null;
  /** What an agent shows to be the one that ran a command, for what only it is given (`COMMAND_CLAIM_HEADER`). */
  claim?: string | undefined;
  /** Its runner is from before claims, and would lose the one a command gives: such a command isn't begun. */
  losesClaims?: boolean;
}

export interface CommandFile {
  fileName: string;
  bytes: number;
  stream: Readable;
}

/** What an action gets beside its arguments: the board it is for, and who asks. */
export interface CommandOn extends ToolContext {
  caller: CommandCaller;
  /** A tool's text tells an agent which tools to call next; the CLI's doesn't. */
  over: "mcp" | "cli";
  /** The caller is an app the owner talks to: it passes on their word, and works in no repository. */
  app?: boolean;
  /** The files the arguments name, read where the caller is. Null for a tool call that brought none: Cortex reads no files. */
  files: PassedOnCall["files"] | null;
}

export interface CommandAction<N extends CommandName, D, S extends object = CommandArgs<N>> {
  /**
   * Checks the arguments and settles what they name (a board's name into its id), so that what the owner says yes to is
   * what runs, whatever is renamed meanwhile. What else the yes is for goes with them, kept as JSON while it waits.
   */
  prepare?(args: CommandArgs<N>, on: CommandOn): S | Promise<S>;
  /**
   * What these arguments take, where that can be more than the command's entry says: one setting is weightier than
   * another. Less than the entry says counts for nothing.
   */
  right?(args: S, on: CommandOn): CommandRight;
  /** Whether it changes what every board shares, so that naming no board is no guess. */
  shared?(args: CommandArgs<N>): boolean;
  /** Whether a board has what the arguments name, where that is neither a task nor a project: a run, a rule. */
  isOn?(args: CommandArgs<N>, services: Services): boolean;
  /** What the owner is asked. Every command that can wait for a yes has one. */
  ask?(args: S, on: CommandOn): CommandQuestion | Promise<CommandQuestion>;
  /**
   * Its question says what an agent may not list without a yes itself, such as when a device was used: the owner reads it on
   * the board, and an agent is told only that it waits.
   */
  asksPrivately?: true;
  run(args: S, on: CommandOn): D | Promise<D>;
  /**
   * What it did in the end, where that can be other than what was asked: the record and the owner's notice say this in
   * place of the question's facts and texts.
   */
  did?(data: D, on: CommandOn): Pick<CommandQuestion, "facts" | "texts">;
  text(data: D, on: CommandOn): string;
  /**
   * The data without the key or the code in it, for a command that makes one. The whole of it goes to whoever asked, once,
   * and this is what the record keeps and everyone else is shown.
   */
  kept?(data: D): D;
  /**
   * The file it gives, for a command whose `saveTo` flag is a `download`: made of its data as it is fetched, by whoever ran it, once
   * the command is done. So such a command is always on the record, also when it only reads.
   */
  file?(data: D, on: CommandOn): CommandFile;
  /** It waited for a yes that didn't come: lets go of what was sent ahead for it. */
  unused?(args: S, on: CommandOn): void;
  /** The tool's answer where a text isn't all of it: an image, or a failure that did something all the same. */
  toolResult?(data: D, on: CommandOn): CallToolResult | null;
}

/** An action whose data is only its own: the list holds them all. */
export type AnyAction = CommandAction<CommandName, unknown>;

/** Types an action by the command it is of. */
export const action = <N extends CommandName, D, S extends object = CommandArgs<N>>(
  name: N,
  it: CommandAction<N, D, S>,
): [N, AnyAction] => [name, it as unknown as AnyAction];

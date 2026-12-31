import { COMMANDS, commandNamed, type CommandName } from "@repo/contracts";
import type { CommandOn } from "./types.ts";

// What commands' texts are written with. A time is said by how long ago it was: Cortex doesn't know the zone of whoever
// reads it.

export const plural = (n: number, word: string, many = `${word}s`): string => `${n} ${n === 1 ? word : many}`;

const span = (minutes: number): string =>
  minutes < 60
    ? plural(minutes, "minute")
    : minutes < 48 * 60
      ? plural(Math.round(minutes / 60), "hour")
      : plural(Math.round(minutes / 1440), "day");

/** "3 hours ago", "just now". */
export function ago(iso: string, now: number = Date.now()): string {
  const minutes = Math.max(0, Math.round((now - new Date(iso).getTime()) / 60_000));
  if (Number.isNaN(minutes)) return "at an unknown time";
  return minutes === 0 ? "just now" : `${span(minutes)} ago`;
}

/** "in 42 minutes". */
export const inTime = (iso: string, now: number = Date.now()): string =>
  `in ${span(Math.max(0, Math.round((new Date(iso).getTime() - now) / 60_000)))}`;

/** "in 1 hour 25 minutes": for what is refused until then, so never less than what is left. */
export function waitUntil(iso: string, now: number = Date.now()): string {
  const minutes = Math.max(1, Math.ceil((new Date(iso).getTime() - now) / 60_000));
  const hours = Math.floor(minutes / 60);
  return ["in", hours && plural(hours, "hour"), minutes % 60 && plural(minutes % 60, "minute")]
    .filter(Boolean)
    .join(" ");
}

/** Rows in columns as wide as their widest cell, two spaces apart. The last column is as long as it is. */
export function columns(rows: ReadonlyArray<ReadonlyArray<string>>): string {
  const widths = (rows[0] ?? []).map((_, i) => Math.max(...rows.map((row) => row[i]?.length ?? 0)));
  return rows
    .map((row) =>
      row
        .map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i]!)))
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
}

/** Names and values, one on each line; those without a value are left out. */
export const facts = (rows: ReadonlyArray<readonly [name: string, value: string | null | undefined | false]>): string =>
  columns(rows.flatMap(([name, value]) => (value ? [[`${name}:`, value]] : [])));

export const lines = (...all: ReadonlyArray<string | null | undefined | false>): string =>
  all.filter((line) => line !== null && line !== undefined && line !== false).join("\n");

/** The commands of the tools whose names no sentence has by chance. */
const TOOLS = new Map(COMMANDS.flatMap((c) => (c.cli && c.mcp?.name.includes("_") ? [[c.mcp.name, c.name]] : [])));
const TOOL = new RegExp(`\\b(${[...TOOLS.keys()].join("|")})\\b(?:\\("#?([^"]+)"[^)]*\\))?`, "g");

/** What a service says is wrong, whose words are an agent's, with commands in place of the tools it names. */
export const inCommands = (message: string): string =>
  message.replaceAll(TOOL, (_call, tool: string, task?: string) => `\`${TOOLS.get(tool)}${task ? ` ${task}` : ""}\``);

/** A command to type next, with the board where there are several: its number or key may be another board's too. */
export function toType({ ctx }: Pick<CommandOn, "ctx">, line: string): string {
  const board = ctx.server?.ref();
  return `\`${line}${board ? ` --board ${board.id}` : ""}\``;
}

/** A command as its reader runs it: over MCP that is its tool, where it has one. */
export function commandWord({ over }: Pick<CommandOn, "over">, name: CommandName): string {
  const tool = over === "mcp" && commandNamed(name)?.mcp?.name;
  return tool || `\`${name}\``;
}

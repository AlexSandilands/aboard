import { withoutLogin } from "../repository.ts";
import type { Command } from "./define.ts";

// A command as it is typed. The command line reads it that way, and the board and `history` show it that way.

const kebab = (name: string): string => name.replaceAll(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

/** An argument's flag, without the dashes. */
export const flagOf = (command: Pick<Command, "flags">, argument: string): string =>
  command.flags?.[argument]?.name ?? kebab(argument);

/** The arguments that name a project, by its repository too. */
const PROJECT_ARGUMENTS = new Set([
  "repository",
  "newRepository",
  "projectId",
  "projects",
  "moveToProjectId",
  "moveToRepository",
]);

/**
 * `args` with no login in a repository's URL. The command line sends them so, and Cortex takes any others so: what a
 * command was asked with is kept, and is told to others.
 */
export function withoutRepositoryLogins<A extends Readonly<Record<string, unknown>>>(args: A): A {
  const clean = (value: unknown): unknown =>
    typeof value === "string" ? withoutLogin(value) : Array.isArray(value) ? value.map(clean) : value;
  return Object.fromEntries(
    Object.entries(args).map(([key, value]) => [key, PROJECT_ARGUMENTS.has(key) ? clean(value) : value]),
  ) as A;
}

/** Typed for an argument that can be cleared: it has none any more. */
export const NONE = "none";

/** One word to a shell, on one line. */
const word = (value: unknown): string => {
  const text = (typeof value === "string" ? value : JSON.stringify(value)).replaceAll(/\s+/g, " ").trim();
  return /^[\w@%+=:,./#-]+$/.test(text) ? text : `"${text.replaceAll(/["\\$`]/g, "\\$&")}"`;
};

/** `backup restore main --task 42`, for a command with these arguments. */
export function typedCommand(command: Command, args: Readonly<Record<string, unknown>>): string {
  const places = (command.positionals ?? []).flatMap((key) => {
    const value = args[key];
    return value === undefined ? [] : Array.isArray(value) ? value.map(word) : [word(value)];
  });
  const flags = Object.entries(args).flatMap(([key, value]) => {
    if (value === undefined || value === false || command.positionals?.includes(key)) return [];
    // The folder's repository, which isn't typed: `--project` takes a repository too.
    const flag = `--${flagOf(command, command.flags?.[key]?.folder ? "projectId" : key)}`;
    if (value === null) return [`${flag} ${NONE}`];
    if (value === true) return [flag];
    return (Array.isArray(value) ? value : [value]).map((one) => `${flag} ${word(one)}`);
  });
  return [command.name, ...places, ...flags].join(" ");
}

import { BRAND, brandEnv, COMMAND_GROUPS, COMMANDS, NONE, type Command } from "@repo/contracts";
import { argsOf, commandsUnder, findCommand, GLOBAL_FLAGS, groupsInOrder, takesText, type Arg } from "./args.ts";
import { EXIT } from "./cli.ts";

// Help, made from the shared list: what is in there is all there is to say about a command.

const offered = (): Command[] => COMMANDS.filter((c) => c.cli);

/** Two columns: names, and what they are. */
function rows(all: ReadonlyArray<readonly [string, string]>): string {
  const width = Math.min(30, Math.max(0, ...all.map(([name]) => name.length)));
  return all.map(([name, about]) => (about ? `  ${name.padEnd(width)}  ${about}` : `  ${name}`).trimEnd()).join("\n");
}

/** Breaks each paragraph where a terminal is usually wide enough. */
const wrap = (text: string): string =>
  text
    .split("\n\n")
    .map((p) => wrapped(p))
    .join("\n\n");

function wrapped(text: string): string {
  const lines = [""];
  for (const word of text.split(" ")) {
    const line = lines.at(-1)!;
    if (line && line.length + word.length + 1 > 90) lines.push(word);
    else lines[lines.length - 1] = line ? `${line} ${word}` : word;
  }
  return lines.join("\n");
}

const listed = (commands: readonly Command[]) => rows(commands.map((c) => [c.name, c.summary]));

const ENVIRONMENT = [
  [brandEnv("SERVER"), "The server to use, by its address."],
  [brandEnv("KEY"), "The key for that server, for a script or a cloud agent."],
  [brandEnv("CLI_HOME"), "The folder for the profiles."],
] as const;
const EXIT_CODES = [
  [String(EXIT.done), "It is done."],
  [String(EXIT.failed), "It failed, or you said no."],
  [String(EXIT.usage), "The words make no command."],
  [String(EXIT.waiting), "It still waits for a yes, or still runs."],
  [String(EXIT.unreachable), "Not signed in, or Cortex can't be reached. `history` says whether something ran."],
] as const;

export const generalHelp = (): string =>
  [
    `${BRAND.name}'s command line: run your board server, Cortex, from a terminal.`,
    `Usage: ${BRAND.id} <command> [words] [flags]`,
    ...groupsInOrder().flatMap((group) => {
      const commands = offered().filter((c) => c.group === group);
      return commands.length > 0 ? [`${COMMAND_GROUPS[group]}\n${listed(commands)}`] : [];
    }),
    `Flags for every command\n${globalFlags()}`,
    `Environment\n${rows(ENVIRONMENT)}`,
    `It ends with\n${rows(EXIT_CODES)}`,
    wrap(
      `\`${BRAND.id} help <command>\` explains one, and \`${BRAND.id} help <words>\` finds one by what it does. What can't be undone waits for your yes on the board.`,
    ),
  ].join("\n\n");

export const groupHelp = (words: readonly string[]): string => {
  const commands = commandsUnder(words);
  return [
    `${COMMAND_GROUPS[commands[0]!.group]}\n${listed(commands)}`,
    `\`${BRAND.id} help <command>\` explains one.`,
  ].join("\n\n");
};

const flagRow = ({ flag, short, value }: { flag: string; short: string | null; value: string | null }): string =>
  `${short ? `-${short}, ` : ""}--${flag}${value ? ` <${value}>` : ""}`;

const globalFlags = (): string => rows(GLOBAL_FLAGS.map((g) => [flagRow(g), g.about]));

const placeOf = (arg: Arg): string => {
  const word = `<${arg.value}>${arg.type === "list" ? "..." : ""}`;
  return arg.required ? word : `[${word}]`;
};

export function usageOf(command: Command): string {
  const args = argsOf(command);
  const places = (command.positionals ?? []).map((key) => placeOf(args.find((a) => a.key === key)!));
  const flags = args.filter((a) => !a.positional);
  const needed = flags.filter((a) => a.required).map((a) => `--${a.flag} <${a.value}>`);
  return [BRAND.id, command.name, ...places, ...needed, ...(flags.length > needed.length ? ["[flags]"] : [])].join(" ");
}

const about = (arg: Arg): string =>
  [
    arg.about,
    arg.choices && `One of: ${arg.choices.join(", ")}.`,
    arg.type === "list" && !arg.positional && "Can be given more than once.",
    arg.nullable && !arg.about.includes(`\`${NONE}\``) && `\`${NONE}\` clears it.`,
  ]
    .filter(Boolean)
    .join(" ");

const RIGHTS: Record<Command["right"], string | null> = {
  anyone: null,
  agentAsks: "Runs at once for you. An agent's waits for your yes on the board.",
  alwaysAsks: "Waits for your yes on the board, whoever runs it. No flag skips that.",
};

/** Where a yes given in chat counts too, which no command that always asks lets it. */
const SPOKEN =
  "An agent on a machine whose agents may pass on your yes can run it with `--said-yes` once you said yes to it in your conversation. Some changes wait for your yes on the board whoever asks: the question says so.";

function stdinLine(args: readonly Arg[]): string[] {
  const words = [...new Set(args.filter(takesText).map((a) => `\`<${a.value}>\``))];
  return words.length > 0 ? [`${words.join(" and ")} can be \`-\`, to read it from the standard input.`] : [];
}

export function commandHelp(command: Command): string {
  const args = argsOf(command);
  const places = args.filter((a) => a.positional);
  const flags = args.filter((a) => !a.positional);
  const right = RIGHTS[command.right];
  return [
    `${command.summary}.`,
    `Usage: ${usageOf(command)}`,
    ...(command.details ? [wrap(command.details)] : []),
    ...(right ? [right] : []),
    ...(command.spokenYes ? [wrap(SPOKEN)] : []),
    ...(places.length > 0 ? [`Words\n${rows(places.map((a) => [`<${a.value}>`, about(a)]))}`] : []),
    ...(flags.length > 0
      ? [`Flags\n${rows(flags.map((a) => [flagRow({ ...a, value: a.type === "switch" ? null : a.value }), about(a)]))}`]
      : []),
    ...stdinLine(args),
    ...(command.examples?.length
      ? [`Examples\n${command.examples.map((e) => `  ${e.does}:\n    ${BRAND.id} ${e.run}`).join("\n")}`]
      : []),
  ].join("\n\n");
}

/** How well a command fits a word somebody looks for: 0 when it doesn't. */
function fit(command: Command, word: string): number {
  // "deleted" finds "delete", and "backups" finds "backup".
  const stem = word.length > 4 ? word.replace(/(?:ing|ed|es|s|e)$/, "") : word;
  const has = (text: string | undefined) => (text ?? "").toLowerCase().includes(stem);
  return (
    // What it is about: "stop sail" is `sail pause`, not another command whose text has both words.
    (command.name.split(" ")[0]!.startsWith(stem) ? 5 : 0) +
    (has(command.name) ? 5 : 0) +
    (has(command.keywords?.join(" ")) ? 4 : 0) +
    (has(command.summary) ? 3 : has(command.details) ? 1 : 0)
  );
}

const LITTLE_WORDS = new Set(["a", "an", "the", "to", "of", "my", "is", "for", "in", "on", "and", "how", "do", "i"]);

export function searchCommands(words: readonly string[]): Command[] {
  const asked = words.flatMap((w) => w.toLowerCase().split(/\s+/)).filter((w) => w.length > 1 && !LITTLE_WORDS.has(w));
  const commands = offered();
  const score = new Map<Command, number>();
  for (const word of asked) {
    const fits = commands.map((command) => ({ command, by: fit(command, word) })).filter(({ by }) => by > 0);
    // A word that is in half of them, such as "board", says less than one that is in two.
    for (const { command, by } of fits) score.set(command, (score.get(command) ?? 0) + by / Math.sqrt(fits.length));
  }
  return [...score]
    .map(([command, by]) => ({ command, score: by }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 8)
    .map(({ command }) => command);
}

/** What `help` found: one command, or some that may be meant. */
export type Helped = { text: string; commands: Command[]; found: boolean };

export function help(words: readonly string[]): Helped {
  if (words.length === 0) return { text: generalHelp(), commands: offered(), found: true };
  const named = findCommand(words);
  if (named && named.length === words.length) {
    return { text: commandHelp(named.command), commands: [named.command], found: true };
  }
  if (commandsUnder(words).length > 0) {
    return { text: groupHelp(words), commands: commandsUnder(words), found: true };
  }
  const commands = searchCommands(words);
  return commands.length > 0
    ? {
        text: `Commands about "${words.join(" ")}"\n${listed(commands)}\n\n\`${BRAND.id} help <command>\` explains one.`,
        commands,
        found: true,
      }
    : {
        text: `No command is about "${words.join(" ")}". \`${BRAND.id} help\` lists them all.`,
        commands,
        found: false,
      };
}

/** A command as `--json` describes it. */
export const described = (command: Command) => ({
  command: command.name,
  summary: command.summary,
  usage: usageOf(command),
  right: command.right,
  changes: command.changes,
  arguments: argsOf(command).map(({ key, flag, type, choices, about: text, required, positional, textOf }) => ({
    name: textOf ?? key,
    flag: `--${flag}`,
    type,
    ...(choices ? { choices } : {}),
    about: text,
    required,
    positional,
    ...(textOf === null ? {} : { file: true }),
  })),
});

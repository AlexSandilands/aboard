import {
  BRAND,
  COMMANDS,
  COMMAND_GROUPS,
  commandNamed,
  flagOf,
  MAX_AGENT_NAME,
  type Command,
  type CommandGroup,
} from "@repo/contracts";
import { z } from "zod";
import { usageError } from "./cli.ts";

// Reading the words typed. Every command's flags come from its entry in the shared list (packages/contracts/src/commands).

/** One argument, as a terminal takes it. */
export interface Arg {
  /** The command's own name for it. */
  key: string;
  /** Without the dashes. */
  flag: string;
  short: string | null;
  type: "text" | "number" | "switch" | "list";
  /** What a value stands for in help. */
  value: string;
  choices: readonly string[] | null;
  about: string;
  required: boolean;
  /** Given by its place too. */
  positional: boolean;
  files: boolean;
}

interface JsonArg {
  type?: string;
  enum?: string[];
  description?: string;
  items?: JsonArg;
}

const known = new Map<string, readonly Arg[]>();

export function argsOf(command: Command): readonly Arg[] {
  const had = known.get(command.name);
  if (had) return had;
  const schema = z.toJSONSchema(z.object(command.input), { io: "input" }) as {
    properties?: Record<string, JsonArg>;
    required?: string[];
  };
  const args = Object.entries(schema.properties ?? {}).flatMap(([key, json]): Arg[] => {
    const own = command.flags?.[key];
    if (own?.hidden) return [];
    const flag = flagOf(command, key);
    const type =
      json.type === "boolean"
        ? "switch"
        : json.type === "integer" || json.type === "number"
          ? "number"
          : json.type === "array"
            ? "list"
            : "text";
    return [
      {
        key,
        flag,
        short: own?.short ?? null,
        type,
        value: own?.value ?? flag,
        choices: json.enum ?? json.items?.enum ?? null,
        about: own?.about ?? json.description ?? json.items?.description ?? "",
        required: schema.required?.includes(key) ?? false,
        positional: command.positionals?.includes(key) ?? false,
        files: own?.files ?? false,
      },
    ];
  });
  known.set(command.name, args);
  return args;
}

/** Those that are taken with every command. */
export interface Globals {
  json: boolean;
  help: boolean;
  version: boolean;
  /** Waits for a yes, and for a command that takes long. */
  wait: boolean;
  server?: string;
  profile?: string;
  board?: string;
  agent?: string;
}

export const GLOBAL_FLAGS = [
  { flag: "json", short: null, value: null, about: "Print the data instead of text." },
  {
    flag: "board",
    short: "b",
    value: "board",
    about: "The board it is for, by name or id, when that isn't the default one.",
  },
  { flag: "profile", short: "p", value: "name", about: "The server to use, as `profile list` names it." },
  { flag: "server", short: null, value: "address", about: "The server to use, by its address." },
  {
    flag: "no-wait",
    short: null,
    value: null,
    about: "Don't wait for a yes on the board, or for a command that takes long.",
  },
  {
    flag: "agent",
    short: null,
    value: "name",
    about: "Run it as an agent, with an agent's rights. Agents are known without it.",
  },
  { flag: "help", short: "h", value: null, about: "Explain the command." },
  { flag: "version", short: "v", value: null, about: "Print this command line's version." },
] as const;
type GlobalFlag = (typeof GLOBAL_FLAGS)[number]["flag"];
type ValuedFlag = "server" | "profile" | "board" | "agent";

export type Parsed =
  | { kind: "command"; command: Command; args: Record<string, unknown>; globals: Globals }
  /** Only the first word of several commands: `boards`. */
  | { kind: "group"; noun: string; globals: Globals }
  | { kind: "none"; globals: Globals };

/** Other words for the first and the last word of a command, for whoever types what another command line taught them. */
const NOUNS: Record<string, string> = {
  task: "tasks",
  board: "boards",
  request: "requests",
  profiles: "profile",
  backups: "backup",
  log: "logs",
  steps: "step",
  "sign-in": "login",
  "sign-out": "logout",
};
const VERBS: Record<string, readonly string[]> = {
  ls: ["list"],
  get: ["show"],
  view: ["show"],
  info: ["show", "status"],
  new: ["create"],
  add: ["create"],
  rm: ["delete", "remove"],
  delete: ["remove"],
  remove: ["delete"],
  mv: ["rename"],
  now: ["run"],
  log: ["history"],
  switch: ["use"],
};

/** The command that these words begin with, and how many of them name it. */
export function findCommand(words: readonly string[]): { command: Command; length: number } | null {
  const [first = "", second] = words;
  const nouns = [first, NOUNS[first]].filter((noun) => noun !== undefined);
  if (second !== undefined) {
    for (const noun of nouns) {
      for (const verb of [second, ...(VERBS[second] ?? [])]) {
        const command = commandNamed(`${noun} ${verb}`);
        if (command) return { command, length: 2 };
      }
    }
  }
  for (const noun of nouns) {
    const command = commandNamed(noun);
    if (command) return { command, length: 1 };
  }
  return null;
}

/** The commands that start with this word: `boards` has several. */
export const commandsUnder = (noun: string): Command[] => {
  const real = NOUNS[noun] ?? noun;
  return COMMANDS.filter((c) => c.cli && c.name.startsWith(`${real} `));
};

/** How far apart two words are, in letters added, left out or changed. */
function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) {
      next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    row = next;
  }
  return row[b.length]!;
}

/** The one of `options` that `word` was probably meant to be. */
export function meant(word: string, options: readonly string[]): string | null {
  const near = options
    .map((option) => ({ option, off: distance(word, option) }))
    .filter(({ option, off }) => off <= Math.max(1, Math.floor(option.length / 3)))
    .sort((a, b) => a.off - b.off);
  return near[0]?.option ?? null;
}

const didYouMean = (word: string, options: readonly string[]): string => {
  const near = meant(word, options);
  return near ? ` Did you mean \`${near}\`?` : "";
};

function unknownCommand(words: readonly string[]): Error {
  const start = words.slice(0, 2).join(" ");
  const names = COMMANDS.filter((c) => c.cli).map((c) => c.name);
  const near = meant(start, names) ?? meant(words[0]!, names);
  return usageError(
    `There is no command \`${start}\`.${near ? ` Did you mean \`${near}\`?` : ""} Look for one with \`${BRAND.id} help ${start}\``,
  );
}

/** Reads the words after the program's name. */
export function parse(argv: readonly string[]): Parsed {
  const globals: Globals = { json: false, help: false, version: false, wait: true };
  const words: string[] = [];
  let found: { command: Command; length: number } | null = null;
  const values = new Map<string, string[]>();
  const switches = new Map<string, boolean>();
  let flagsOver = false;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (flagsOver || token === "-" || !token.startsWith("-") || /^-\d/.test(token)) {
      words.push(token);
      // Its flags are known from here on. The next word may still make it another command's name.
      const next = argv[i + 1];
      if (!found && !(words.length === 1 && next !== undefined && findCommand([token, next])?.length === 2)) {
        found = findCommand(words);
      }
      continue;
    }
    if (token === "--") {
      flagsOver = true;
      continue;
    }
    const long = token.startsWith("--");
    const equals = token.indexOf("=");
    const name = token.slice(long ? 2 : 1, equals < 0 ? undefined : equals);
    const inline = equals < 0 ? null : token.slice(equals + 1);
    const args = found ? argsOf(found.command) : [];
    const own = args.find((arg) => (long ? arg.flag === name : arg.short === name));
    const shared = own ? undefined : GLOBAL_FLAGS.find((g) => (long ? g.flag === name : g.short === name));
    if (!own && !shared) {
      const all = [...args.map((a) => a.flag), ...GLOBAL_FLAGS.map((g) => g.flag)].map((flag) => `--${flag}`);
      const where = found
        ? `\`${found.command.name}\` has no flag ${token}.`
        : `There is no flag ${token} before a command.`;
      throw usageError(`${where}${didYouMean(token, all)}`);
    }
    const shown = long ? `--${name}` : `-${name}`;
    if (own ? own.type === "switch" : shared!.value === null) {
      if (inline !== null && !/^(?:true|false)$/.test(inline)) throw usageError(`${shown} takes no value`);
      const on = inline !== "false";
      if (own) switches.set(own.key, on);
      else setSwitch(globals, shared!.flag, on);
      continue;
    }
    let value = inline;
    if (value === null) {
      const next = argv[i + 1];
      const isFlag = (text: string) =>
        text === "--" ||
        [...args, ...GLOBAL_FLAGS].some(({ flag }) => text === `--${flag}` || text.startsWith(`--${flag}=`));
      if (next === undefined || isFlag(next))
        throw usageError(`${shown} needs a value: ${shown} <${own?.value ?? shared!.value}>`);
      value = next;
      i += 1;
    }
    if (own) values.set(own.key, [...(values.get(own.key) ?? []), value]);
    else setGlobal(globals, shared!.flag as ValuedFlag, value);
  }

  if (!found) {
    const [noun] = words;
    if (noun === undefined) return { kind: "none", globals };
    if (words.length === 1 && commandsUnder(noun).length > 0) return { kind: "group", noun, globals };
    throw unknownCommand(words);
  }
  const { command, length } = found;
  if (globals.help) return { kind: "command", command, args: {}, globals };
  place(command, words.slice(length), values);
  return { kind: "command", command, args: typed(command, values, switches), globals };
}

function setSwitch(globals: Globals, flag: GlobalFlag, on: boolean): void {
  if (flag === "no-wait") globals.wait = !on;
  else globals[flag as "json" | "help" | "version"] = on;
}

/** An empty one, as an unset variable leaves it, would otherwise pass for one that wasn't given: another server, other rights. */
function setGlobal(globals: Globals, flag: ValuedFlag, given: string): void {
  const value = given.trim();
  if (value === "") throw usageError(`--${flag} needs a value, and got an empty one`);
  if (flag === "agent" && value.length > MAX_AGENT_NAME) {
    throw usageError(`--agent takes a name of up to ${MAX_AGENT_NAME} characters`);
  }
  globals[flag] = value;
}

/** Gives the words after the command's name to the arguments that go by their place. */
function place(command: Command, words: readonly string[], values: Map<string, string[]>): void {
  const args = argsOf(command);
  // One that was given by its flag has its value already.
  const places = (command.positionals ?? [])
    .map((key) => args.find((a) => a.key === key)!)
    .filter((a) => !values.has(a.key));
  const left = [...words];
  for (const arg of places) {
    if (left.length === 0) break;
    values.set(arg.key, arg.type === "list" ? left.splice(0) : left.splice(0, 1));
  }
  if (left.length === 0) return;
  const takes =
    places.length === 0 ? "takes no words after it" : `takes ${places.map((a) => `<${a.value}>`).join(" ")}`;
  throw usageError(
    `\`${command.name}\` ${takes}, so "${left.join(" ")}" is too much.${places.some((a) => a.type === "text") ? " Put quotes around a name with spaces." : ""}`,
  );
}

/** The arguments as the command takes them, checked as Cortex will check them. */
function typed(
  command: Command,
  values: Map<string, string[]>,
  switches: Map<string, boolean>,
): Record<string, unknown> {
  const out: Record<string, unknown> = Object.fromEntries(switches);
  for (const arg of argsOf(command)) {
    const given = values.get(arg.key);
    if (!given) {
      if (!arg.required) continue;
      throw usageError(
        `\`${command.name}\` needs ${arg.positional ? `<${arg.value}>` : `--${arg.flag} <${arg.value}>`}. ${arg.about}`.trim(),
      );
    }
    if (arg.type === "list") {
      out[arg.key] = given;
      continue;
    }
    if (given.length > 1) throw usageError(`--${arg.flag} is given ${given.length} times, and takes one value`);
    const [value] = given;
    if (arg.type === "number") {
      if (!/^-?\d+(?:\.\d+)?$/.test(value!)) throw usageError(`--${arg.flag} takes a number, not "${value}"`);
      out[arg.key] = Number(value);
    } else out[arg.key] = value;
  }
  const checked = z.object(command.input).safeParse(out);
  if (!checked.success) {
    const [issue] = checked.error.issues;
    const arg = argsOf(command).find((a) => a.key === issue!.path[0]);
    const which = arg ? (arg.positional ? `<${arg.value}>` : `--${arg.flag}`) : "That";
    throw usageError(arg?.choices ? `${which} is one of: ${arg.choices.join(", ")}` : `${which}: ${issue!.message}`);
  }
  return out;
}

export const groupsInOrder = (): CommandGroup[] => Object.keys(COMMAND_GROUPS) as CommandGroup[];

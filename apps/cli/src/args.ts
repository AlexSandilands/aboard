import {
  BRAND,
  COMMANDS,
  COMMAND_GROUPS,
  commandNamed,
  flagOf,
  MAX_AGENT_NAME,
  NONE,
  type Command,
  type CommandFlag,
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
  type: "text" | "number" | "switch" | "list" | "json";
  /** What a value stands for in help. */
  value: string;
  choices: readonly string[] | null;
  about: string;
  required: boolean;
  /** Given by its place too. */
  positional: boolean;
  /** Paths of images, which go along with the call. */
  files: boolean;
  /** `none` clears it. */
  nullable: boolean;
  /** This flag is the path of a file, whose text is the argument of that name. */
  textOf: string | null;
  /** The path to save what the command gives at. Cortex doesn't hear of it. */
  saveTo: CommandFlag["saveTo"] | null;
  upload: boolean;
}

interface JsonArg {
  /** Several, for a boolean that can be null. */
  type?: string | string[];
  enum?: string[];
  description?: string;
  items?: JsonArg;
  anyOf?: JsonArg[];
}

/** An argument's type where it can be null, and whether it can. */
function unwrapped(json: JsonArg): { json: JsonArg; nullable: boolean } {
  if (Array.isArray(json.type)) {
    const types = json.type.filter((type) => type !== "null");
    return {
      json: { ...json, type: types.length === 1 ? types[0]! : types },
      nullable: types.length < json.type.length,
    };
  }
  const some = json.anyOf?.filter((one) => one.type !== "null");
  if (!some || some.length === json.anyOf!.length) return { json, nullable: false };
  const inner = some.length === 1 ? some[0]! : { anyOf: some };
  return { json: { ...inner, description: json.description ?? inner.description }, nullable: true };
}

const known = new Map<string, readonly Arg[]>();

export function argsOf(command: Command): readonly Arg[] {
  const had = known.get(command.name);
  if (had) return had;
  const schema = z.toJSONSchema(z.object(command.input), { io: "input" }) as {
    properties?: Record<string, JsonArg>;
    required?: string[];
  };
  const args = Object.entries(schema.properties ?? {}).flatMap(([key, property]): Arg[] => {
    const own = command.flags?.[key];
    const positional = command.positionals?.includes(key) ?? false;
    if (own?.hidden || (own?.folder && !positional)) return [];
    const { json, nullable } = unwrapped(property);
    const flag = flagOf(command, key);
    const type =
      own?.value === "json"
        ? "json"
        : json.type === "boolean"
          ? "switch"
          : json.type === "integer" || json.type === "number"
            ? "number"
            : json.type === "array"
              ? "list"
              : "text";
    const arg: Arg = {
      key,
      flag,
      short: own?.short ?? null,
      type,
      value: own?.value ?? flag,
      choices: json.enum ?? json.items?.enum ?? null,
      about: own?.about ?? json.description ?? json.items?.description ?? "",
      required: own?.needed ?? schema.required?.includes(key) ?? false,
      positional,
      files: own?.files ?? false,
      nullable,
      textOf: null,
      saveTo: own?.saveTo ?? null,
      upload: own?.upload ?? false,
    };
    if (!own?.file) return [arg];
    const instead = positional ? `<${arg.value}>` : `--${flag}`;
    return [
      arg,
      {
        ...arg,
        key: `${key} file`,
        flag: own.file,
        short: null,
        type: "text",
        value: "path",
        choices: null,
        about: `Reads ${instead} from this file.`,
        required: false,
        positional: false,
        nullable: false,
        textOf: key,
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
  /** An agent passes on a yes the user gave in their conversation. */
  saidYes: boolean;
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
  {
    flag: "said-yes",
    short: null,
    value: null,
    about:
      "For an agent: the user said yes to exactly this in your conversation. It counts for a change of settings, on a machine whose agents may pass on their yes.",
  },
  { flag: "help", short: "h", value: null, about: "Explain the command." },
  { flag: "version", short: "v", value: null, about: "Print this command line's version." },
] as const;
type GlobalFlag = (typeof GLOBAL_FLAGS)[number]["flag"];
type ValuedFlag = "server" | "profile" | "board" | "agent";

/** An argument whose text is still to be read: from a file, or from the standard input (`path` null). */
export interface TextSource {
  key: string;
  path: string | null;
}

export type Parsed =
  | { kind: "command"; command: Command; args: Record<string, unknown>; texts: TextSource[]; globals: Globals }
  /** Only the first words of several commands: `boards`. */
  | { kind: "group"; words: string[]; globals: Globals }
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
  epic: "epics",
  link: "links",
  project: "projects",
  machine: "machines",
  plans: "plan",
  reviews: "review",
  session: "sessions",
  automation: "automations",
  suggestion: "suggestions",
  setting: "settings",
  config: "settings",
  skill: "skills",
  model: "models",
  provider: "providers",
  notification: "notifications",
  label: "labels",
  limit: "limits",
  check: "checks",
  "sign-in": "login",
  "sign-out": "logout",
};
const VERBS: Record<string, readonly string[]> = {
  ls: ["list"],
  list: ["show"],
  get: ["show"],
  view: ["show"],
  info: ["show", "status"],
  new: ["create", "add"],
  add: ["create"],
  create: ["add"],
  update: ["edit"],
  change: ["edit"],
  comment: ["note"],
  rm: ["delete", "remove"],
  delete: ["remove"],
  remove: ["delete"],
  mv: ["rename"],
  now: ["run"],
  log: ["history"],
  switch: ["use"],
  color: ["colour"],
  colors: ["colour"],
};

/** The most words a command's name has: `projects checks show`. */
const NAME_WORDS = 3;

const nounsOf = (word: string): string[] => [word, NOUNS[word]].filter((noun) => noun !== undefined);

/** The command that these words begin with, and how many of them name it. */
export function findCommand(words: readonly string[]): { command: Command; length: number } | null {
  for (let length = Math.min(NAME_WORDS, words.length); length > 0; length -= 1) {
    const last = words[length - 1]!;
    const verbs = length === 1 ? nounsOf(last) : [last, ...(VERBS[last] ?? [])];
    // Every word before the last says what it is about.
    let starts = [""];
    for (const word of words.slice(0, length - 1)) {
      starts = starts.flatMap((start) => nounsOf(word).map((noun) => `${start}${noun} `));
    }
    for (const start of starts) {
      for (const verb of verbs) {
        const command = commandNamed(`${start}${verb}`);
        if (command) return { command, length };
      }
    }
  }
  return null;
}

/** The commands that start with these words: `boards` has several, and so has `projects checks`. */
export const commandsUnder = (words: readonly string[]): Command[] => {
  const start = words.map((word) => NOUNS[word] ?? word).join(" ");
  return COMMANDS.filter((c) => c.cli && c.name.startsWith(`${start} `));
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
  const globals: Globals = { json: false, help: false, version: false, wait: true, saidYes: false };
  const words: string[] = [];
  let found: { command: Command; length: number } | null = null;
  const values = new Map<string, string[]>();
  const switches = new Map<string, boolean | null>();
  let flagsOver = false;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (flagsOver || token === "-" || !token.startsWith("-") || /^-\d/.test(token)) {
      words.push(token);
      // Its flags are known from here on. The next word may still make it another command's name.
      const next = argv[i + 1];
      const longer = next !== undefined && (findCommand([...words, next])?.length ?? 0) > words.length;
      if (!found && !longer) found = findCommand(words);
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
      // Only `none` is taken from the next word: whatever else follows a switch is the command's.
      const next = own?.nullable && inline === null && argv[i + 1]?.toLowerCase() === NONE;
      if (next) i += 1;
      if (next || (own?.nullable && inline?.toLowerCase() === NONE)) {
        switches.set(own.key, null);
        continue;
      }
      if (inline !== null && !/^(?:true|false)$/.test(inline)) {
        throw usageError(`${shown} takes no value${own?.nullable ? ` but \`${NONE}\` and \`=false\`` : ""}`);
      }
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
    if (words.length === 0) return { kind: "none", globals };
    if (commandsUnder(words).length > 0) return { kind: "group", words, globals };
    throw unknownCommand(words);
  }
  const { command, length } = found;
  if (globals.help) return { kind: "command", command, args: {}, texts: [], globals };
  place(command, words.slice(length), values);
  return { kind: "command", command, ...typed(command, values, switches), globals };
}

function setSwitch(globals: Globals, flag: GlobalFlag, on: boolean): void {
  if (flag === "no-wait") globals.wait = !on;
  else if (flag === "said-yes") globals.saidYes = on;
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

const once = (arg: Arg, given: readonly string[]): string => {
  if (given.length > 1) throw usageError(`--${arg.flag} is given ${given.length} times, and takes one value`);
  return given[0]!;
};

/** The arguments as the command takes them, checked as Cortex will check them, and those whose text is to be read. */
function typed(
  command: Command,
  values: Map<string, string[]>,
  switches: Map<string, boolean | null>,
): { args: Record<string, unknown>; texts: TextSource[] } {
  const args: Record<string, unknown> = Object.fromEntries(switches);
  const texts: TextSource[] = [];
  const all = argsOf(command);
  for (const arg of all) {
    const given = values.get(arg.key);
    if (arg.textOf !== null) {
      if (!given) continue;
      const other = all.find((a) => a.key === arg.textOf)!;
      if (values.has(other.key)) {
        throw usageError(
          `Give ${other.positional ? `<${other.value}>` : `--${other.flag}`} or --${arg.flag}, not both`,
        );
      }
      const path = once(arg, given);
      texts.push({ key: arg.textOf, path: path === "-" ? null : path });
      continue;
    }
    if (!given) {
      const file = all.find((a) => a.textOf === arg.key);
      if (!arg.required || (file && values.has(file.key))) continue;
      const or = file ? `, or --${file.flag} <${file.value}>` : "";
      throw usageError(
        `\`${command.name}\` needs ${arg.positional ? `<${arg.value}>` : `--${arg.flag} <${arg.value}>`}${or}. ${arg.about}`.trim(),
      );
    }
    if (arg.type === "list") {
      // Alone it clears the list: with others it is one of them.
      args[arg.key] = arg.nullable && given.length === 1 && given[0]!.toLowerCase() === NONE ? null : given;
      continue;
    }
    const value = once(arg, given);
    if (arg.nullable && value.toLowerCase() === NONE) args[arg.key] = null;
    else if (value === "-" && takesText(arg)) texts.push({ key: arg.key, path: null });
    else if (arg.type === "json") args[arg.key] = jsonIn(arg, value);
    else if (arg.type === "number") {
      if (!/^-?\d+(?:\.\d+)?$/.test(value)) throw usageError(`--${arg.flag} takes a number, not "${value}"`);
      args[arg.key] = Number(value);
    } else args[arg.key] = value;
  }
  if (texts.filter((t) => t.path === null).length > 1) {
    throw usageError("Only one text can come from the standard input");
  }
  check(
    command,
    args,
    texts.map((t) => t.key),
  );
  return { args, texts };
}

/** Whether `-` stands for the standard input. */
export const takesText = (arg: Arg): boolean =>
  arg.type === "json" || (arg.type === "text" && arg.textOf === null && arg.value === "text");

function jsonIn(arg: Arg, text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw usageError(`--${arg.flag} takes JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** `args` with the texts that were read for it. */
export function withTexts(
  command: Command,
  args: Record<string, unknown>,
  texts: ReadonlyArray<{ key: string; text: string }>,
): Record<string, unknown> {
  const all = { ...args };
  for (const { key, text } of texts) {
    const arg = argsOf(command).find((a) => a.key === key)!;
    all[key] = arg.type === "json" ? jsonIn(arg, text) : text;
  }
  check(command, all);
  return all;
}

/** Refuses what the command won't take, leaving out what is still to be read. */
function check(command: Command, args: Record<string, unknown>, unread: readonly string[] = []): void {
  const checked = z.object(command.input).safeParse(args);
  const issue = checked.error?.issues.find(({ path }) => !unread.includes(String(path[0])));
  if (!issue) return;
  const [key, ...within] = issue.path;
  const arg = argsOf(command).find((a) => a.key === key);
  const which = arg ? (arg.positional ? `<${arg.value}>` : `--${arg.flag}`) : "That";
  const at = arg?.type === "json" && within.length > 0 ? ` (${within.join(".")})` : "";
  throw usageError(arg?.choices ? `${which} is one of: ${arg.choices.join(", ")}` : `${which}${at}: ${issue.message}`);
}

export const groupsInOrder = (): CommandGroup[] => Object.keys(COMMAND_GROUPS) as CommandGroup[];

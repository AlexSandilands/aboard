import {
  ModelChoice,
  modelChoiceKey,
  NONE,
  parseModelChoiceKey,
  ReviewSkillRef,
  type CommandQuestion,
} from "@repo/contracts";
import { AppError } from "../errors.ts";
import type { CommandOn } from "./types.ts";

// Settings as they are typed in a terminal, and as they are shown there: a switch is on or off, a model one word, and
// what has no short form is JSON.

const SWITCH: Record<string, boolean> = { on: true, true: true, yes: true, off: false, false: false, no: false };

const MODEL = /^(?:inherit$|(?:tier|profile|model):)/;
const BUILTIN_SKILL = "builtin";

/** What reads a value: a schema of contracts, or anything that answers as one. */
export interface Reads {
  safeParse(value: unknown): { success: boolean };
}

function json(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** All that `text` can stand for, the likeliest first. */
function* meanings(text: string): Generator {
  const word = text.trim();
  if (word.toLowerCase() === NONE) yield null;
  yield text;
  if (Object.hasOwn(SWITCH, word.toLowerCase())) yield SWITCH[word.toLowerCase()];
  if (/^-?\d+(?:\.\d+)?$/.test(word)) yield Number(word);
  // A word that names no model reads as inherit, which nobody typed.
  if (MODEL.test(word)) {
    const choice = parseModelChoiceKey(word);
    if (word === "inherit" || choice !== "inherit") yield choice;
  }
  if (word === BUILTIN_SKILL) yield { source: BUILTIN_SKILL };
  if (/^[[{"]/.test(word)) yield json(word);
}

/** What `text` is for a setting that takes `schema`; undefined when it can't be that. */
export function typedValue(schema: Reads, text: string): unknown {
  for (const value of meanings(text)) {
    if (value !== undefined && schema.safeParse(value).success) return value;
  }
  return undefined;
}

/** `key=value`, as `--set` takes it. */
export function setting(typed: string): { key: string; value: string } {
  const at = typed.indexOf("=");
  if (at < 1) throw new AppError("VALIDATION", `"${typed}" isn't a setting and its value: write it as name=value`);
  return { key: typed.slice(0, at).trim(), value: typed.slice(at + 1) };
}

/** A value as it is typed, and so as it is shown. */
export function shownValue(value: unknown): string {
  if (value === null || value === undefined) return NONE;
  if (typeof value === "boolean") return value ? "on" : "off";
  if (typeof value === "string") return value === "" ? '""' : value;
  if (typeof value === "number") return String(value);
  if (typeof value === "object" && !Array.isArray(value)) {
    const model = ModelChoice.safeParse(value);
    if (model.success) return modelChoiceKey(model.data);
    const skill = ReviewSkillRef.safeParse(value);
    if (skill.success) return skill.data.source === BUILTIN_SKILL ? BUILTIN_SKILL : skill.data.name;
  }
  return JSON.stringify(value);
}

/** The same, short enough for a line of a list. */
export const inShort = (value: unknown, most = 100): string => {
  const text = shownValue(value).replaceAll(/\s+/g, " ");
  return text.length > most ? `${text.slice(0, most - 1)}…` : text;
};

/** The skill a setting is to name: the board's own, a skill the board holds, or one its machines said they have. */
export function skillNamed({ services, ctx }: CommandOn, name: string): ReviewSkillRef {
  const wanted = name.trim().toLowerCase();
  if (wanted === BUILTIN_SKILL) return { source: BUILTIN_SKILL };
  const held = services.skills.find(wanted);
  if (held?.source === "builtin") {
    throw new AppError("VALIDATION", `${held.name} is what \`${BUILTIN_SKILL}\` stands for where it is offered`);
  }
  if (held) return { source: "global", name: held.name, path: `~/.claude/skills/${held.name}/SKILL.md` };
  const theirs = ctx.integrations.skillSyncs.list().flatMap((machine) => machine.others);
  const found = theirs.find((s) => s.name.toLowerCase() === wanted);
  if (found) return { source: "global", name: found.name, path: `${found.root}/${found.name}/SKILL.md` };
  throw new AppError("NOT_FOUND", `There is no skill ${name}. \`skills list\` has the board's`);
}

/** What a question says of one change: on its line when it is short, else as a text of its own, read in full. */
export function changes(all: ReadonlyArray<{ label: string; before: unknown; after: unknown }>): {
  facts: CommandQuestion["facts"];
  texts?: CommandQuestion["texts"];
} {
  const read = all.map(({ label, before, after }) => ({ label, before: whole(before), after: whole(after) }));
  const long = read.filter(({ before, after }) => [before, after].some((t) => t.length > 160 || t.includes("\n")));
  return {
    facts: read
      .filter((change) => !long.includes(change))
      .map(({ label, before, after }) => ({ label, value: before === after ? after : `${before} → ${after}` })),
    ...(long.length > 0 ? { texts: long } : {}),
  };
}

/** A value in full: what is JSON on lines of its own, so that a change in it can be seen. */
const whole = (value: unknown): string => {
  const text = shownValue(value);
  return text.length > 160 && typeof value === "object" ? JSON.stringify(value, null, 2) : text;
};

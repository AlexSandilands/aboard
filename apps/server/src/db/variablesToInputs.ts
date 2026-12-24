import { brandEnv, contextNames, type CustomAction, isOffContext } from "@repo/contracts";
import type { Db } from "./database.ts";

// Automation variables are gone: named values a custom automation read, set for every project with a project's own over
// them. Each one an automation reads becomes an input of it, holding the value. An input has one value, so where a project
// had another one, or none, the automation is switched off, and `off_because` says why, and what the values were, until the
// user has seen to it. One that can't run right anywhere stays off until they have edited it (`off_until_edited`), and one
// whose script couldn't be changed until it reads none of them any more (`gone_variables_json`, stillReadsVariables).

/** As CUSTOM_INPUTS_MAX and the other limits stored text is read back with: a row over one couldn't be read any more. */
const INPUTS_MAX = 20;
const NAME_MAX = 40;
const PROMPT_MAX = 20_000;
const COMMAND_MAX = 4_000;
const SCRIPT_MAX = 100_000;

interface Input {
  name: string;
  label: string;
  type: string;
  default: string;
  value: string;
}
type Action = { inputs?: Input[] } & (
  | { kind: "agent"; prompt: string; check?: { language?: string; body: string } | null }
  | { kind: "shell"; command: string }
  | { kind: "script"; language?: string; body: string }
);
type Values = Record<string, string>;

const VAR_ENV = brandEnv("VAR_");
const NAME = "[a-z][a-z0-9_]{0,39}";
/** `{{vars.name}}` in a prompt. */
const IN_PROMPT = new RegExp(`(\\{\\{\\s*)vars\\.(${NAME})(\\s*\\}\\})`, "g");
/** `<PREFIX>_VAR_<NAME>`; PowerShell's `$env:` names take any case. */
const IN_ENV = new RegExp(`\\b${VAR_ENV}(${NAME})(?![A-Za-z0-9_])`, "gi");
/** `ctx.vars.name`, where a method call is not a name. */
const AS_MEMBER = new RegExp(`(\\.)vars(\\??\\.)(${NAME})\\b(?!\\s*\\()`, "g");
/** `ctx.vars["name"]` and `ctx["vars"]["name"]`. */
const AS_INDEX = new RegExp(`(\\.|\\[\\s*["'])vars((?:["']\\s*\\])?(?:\\?\\.)?\\[\\s*["'])(${NAME})(["']\\s*\\])`, "g");
/** `ctx["vars"].name`, as Node may write it. */
const AS_INDEX_MEMBER = new RegExp(`(\\[\\s*["'])vars(["']\\s*\\]\\??\\.)(${NAME})\\b(?!\\s*\\()`, "g");
/** `ctx["vars"].get("name")`: Python's way to read one that may not be there. */
const AS_GET = new RegExp(`(\\.|\\[\\s*["'])vars((?:["']\\s*\\])?\\.get\\(\\s*["'])(${NAME})(["'])`, "g");

/**
 * What a new script started with that named variables: the app's own text, so it goes, and what it said of inputs stays.
 * A script is not searched for comments, as a line that looks like one can be text it writes.
 */
const STARTER_TEXT: ReadonlyArray<[RegExp, string]> = [
  [/"Variables:", ctx(?:\.vars|\['vars'\]), /g, ""],
  [/Variables: \$\(\$ctx\.vars \| ConvertTo-Json -Compress\) /g, ""],
  [/ inputs, vars, task, pr \}\.$/gm, " inputs, task, pr }."],
  [
    /^(?:#|\/\/) vars are the project's variables \(Settings › [^)]*\)\. Reading one by name means [^\n]*(?:\n|$)/gm,
    "",
  ],
  [/^# Each variable is \S+ and each input (\S+); naming a variable means [^\n]*$/gm, "# Each input is $1."],
];

/** What is left of `vars` in a script once each read this can see is an input's: all of them, or under another name. */
const LEFT = [
  new RegExp(`${VAR_ENV.slice(0, -1)}(?![A-Z0-9])`, "i"),
  /\.vars\b(?!\s*\()/i,
  /["'`]vars["'`]/i,
  // `const { vars } = ctx`, or as a function's parameter.
  /\{(?:[^{}]|\{[^{}]*\})*\bvars\b(?:[^{}]|\{[^{}]*\})*\}\s*(?:=(?!=)|\)|,)/,
];

/**
 * Any other mention, such as in a `jq` filter or a template literal. It may be a name of the script's own, so it counts
 * only on a board that has variables: switching off one automation too many is the safer mistake there.
 */
const MENTIONED = [/(?<![\w-])vars\b(?!\s*\()/i, /(?<![A-Za-z0-9])_VAR_/i];
const mentionsThem = (script: string): boolean =>
  script.split("\n").some((line) => !/^\s*(?:#|\/\/)/.test(line) && MENTIONED.some((mention) => mention.test(line)));

/** Reads `name`, and says whether it can do without: a read that needs one never ran where it had no value. */
type Rename = (name: string, needed: boolean) => string;

/** What a script is in and what the board had, to tell what may be a read from a file's name. */
interface Script {
  language: string;
  /** The names of the board's variables, every project's included. */
  known: ReadonlySet<string>;
}

/** `prod.vars.yml`: what follows is a file's ending, whatever comes before. */
const FILE_END = /^(?:ya?ml|json5?|env|ini|toml|cfg|conf|txt|sh|bash|ps1|py|js|ts|tf|tfvars|local|example|enc)$/i;

/**
 * The script with the names of files that have `.vars` in them taken out, for what is left to be looked through. One that
 * ends as a variable is called stays: `data.vars.env`.
 */
function withoutFiles(script: string, { language, known }: Script): string {
  const contexts = contextNames(script);
  const usesJq = /\bjq\b/.test(script);
  return script.replace(/\.vars\b(?:\.([a-z_][\w-]*))?(?!\s*\()/gi, (all, name: string | undefined, offset: number) => {
    const before = script.slice(0, offset);
    if (isOffContext(before, contexts) || (name !== undefined && known.has(name.toLowerCase()))) return all;
    if (name !== undefined && FILE_END.test(name)) return " ";
    // In a shell only jq reads with a dot, and nothing comes before it.
    return language === "sh" && (/[\w)\]}/~-]$/.test(before) || !usesJq) ? " " : all;
  });
}

/** Whether a script may read variables: more than there are, rather than fewer. */
function mayRead(script: string, about: Script): boolean {
  const looked = withoutFiles(script, about);
  return LEFT.some((left) => left.test(looked)) || (about.known.size > 0 && mentionsThem(looked));
}

/** The command, script or check script of an action, "" for none. A command runs in a shell. */
const scriptOf = (action: Action): { language: string; body: string } =>
  action.kind === "shell"
    ? { language: "sh", body: action.command }
    : { language: "sh", body: "", ...(action.kind === "agent" ? action.check : action) };

/**
 * Whether an action the update couldn't convert still may read the variables there were, `gone`: looked at as the update
 * did, so one saved as it was does.
 */
export function stillReadsVariables(action: CustomAction, gone: readonly string[]): boolean {
  const { language, body } = scriptOf(action);
  return mayRead(body, { language, known: new Set(gone) });
}

/**
 * The script with its reads changed: by the environment, and off what is plainly its context (contextNames), whatever the
 * variable is called. `config.vars.x` may be the script's own, also where the board has an `x`, so it stays as it is.
 */
function rewriteScript(body: string, rename: Rename): string {
  const contexts = contextNames(body);
  const isRead = (text: string, at: number) => isOffContext(text.slice(0, at), contexts);
  const starter = STARTER_TEXT.reduce((text, [was, is]) => text.replace(was, is), body);
  return starter
    .replace(IN_ENV, (_all, name: string) => brandEnv(`INPUT_${rename(name.toLowerCase(), true).toUpperCase()}`))
    .replace(AS_GET, (all, open: string, mid: string, name: string, end: string, at: number, text: string) =>
      isRead(text, at) ? [open, "inputs", mid, rename(name, false), end].join("") : all,
    )
    .replace(AS_INDEX, (all, open: string, mid: string, name: string, end: string, at: number, text: string) =>
      isRead(text, at) ? [open, "inputs", mid, rename(name, !mid.includes("?.")), end].join("") : all,
    )
    .replace(AS_INDEX_MEMBER, (all, open: string, mid: string, name: string, at: number, text: string) =>
      isRead(text, at) ? [open, "inputs", mid, rename(name, !mid.includes("?."))].join("") : all,
    )
    .replace(AS_MEMBER, (all, open: string, mid: string, name: string, at: number, text: string) =>
      isRead(text, at) ? [open, "inputs", mid, rename(name, !mid.includes("?."))].join("") : all,
    );
}

const rewritePrompt = (prompt: string, rename: Rename): string =>
  prompt.replace(IN_PROMPT, (_all, open: string, name: string, end: string) =>
    [open, "inputs.", rename(name, true), end].join(""),
  );

const hasText = (action: Action): boolean => {
  const text = action.kind === "agent" ? action.prompt : action.kind === "shell" ? action.command : action.body;
  return typeof text === "string";
};

/** The action with inputs for its variables, the variables it read, and what stands in the way of that. */
function convert(
  action: Action,
  known: ReadonlySet<string>,
): {
  action: Action;
  reads: Map<string, boolean>;
  names: Map<string, string>;
  unsafe: string | null;
  /** It is unsafe for what its script may still read. */
  left: boolean;
} {
  const inputs = action.inputs ?? [];
  const taken = new Set(inputs.map((input) => input.name));
  const reads = new Map<string, boolean>();
  // Not an object: `constructor` is a name a variable could have.
  const names = new Map<string, string>();
  const rename: Rename = (name, needed) => {
    reads.set(name, needed || (reads.get(name) ?? false));
    const named = names.get(name);
    if (named) return named;
    let next = name;
    for (let n = 2; taken.has(next); n += 1) next = `${name.slice(0, NAME_MAX - `_${n}`.length)}_${n}`;
    taken.add(next);
    names.set(name, next);
    return next;
  };
  let next: Action;
  let tooLong: boolean;
  if (action.kind === "agent") {
    const prompt = rewritePrompt(action.prompt, rename);
    const check = action.check ? { ...action.check, body: rewriteScript(action.check.body, rename) } : action.check;
    tooLong = prompt.length > PROMPT_MAX || (check?.body.length ?? 0) > SCRIPT_MAX;
    next = { ...action, prompt, ...(check === undefined ? {} : { check }) };
  } else if (action.kind === "script") {
    next = { ...action, body: rewriteScript(action.body, rename) };
    tooLong = next.body.length > SCRIPT_MAX;
  } else {
    next = { ...action, command: rewriteScript(action.command, rename) };
    tooLong = next.command.length > COMMAND_MAX;
  }
  const which = action.kind === "agent" ? "check script" : action.kind === "script" ? "script" : "command";
  const { language, body } = scriptOf(next);
  const left = mayRead(body, { language, known });
  const unsafe = left
    ? `its ${which} reads them in a way the update couldn't change`
    : tooLong
      ? "it would be too long with the names changed"
      : inputs.length + reads.size > INPUTS_MAX
        ? `it would have more than ${INPUTS_MAX} inputs`
        : null;
  return { action: next, reads, names, unsafe, left };
}

/** A variable's value, or undefined: only one that was set, never what every object has (`constructor`). */
const valueIn = (values: Values, name: string): string | undefined =>
  Object.hasOwn(values, name) ? values[name] : undefined;
const isBlank = (value: string | undefined): boolean => value === undefined || value.trim() === "";

/** A variable's label as an input: `jira_key` is "Jira key". */
const labelOf = (name: string): string => {
  const words = name.replaceAll("_", " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

const listed = (all: readonly string[]): string =>
  all.length > 1 ? `${all.slice(0, -1).join(", ")} and ${all.at(-1)}` : (all[0] ?? "");
const quoted = (names: readonly string[]): string => listed(names.map((name) => `\`${name}\``));
const its = (names: readonly string[]): string => (names.length > 1 ? "its inputs" : "its input");

function parsed(text: string | null | undefined): unknown {
  try {
    return JSON.parse(text ?? "null");
  } catch {
    return null;
  }
}

/** A stored list of variables by name; a hand-edited entry that isn't one is left out, as it was when read. */
function valuesIn(text: string | null | undefined): Values {
  const list = parsed(text);
  return Object.fromEntries(
    (Array.isArray(list) ? list : []).flatMap((entry: { name?: unknown; value?: unknown } | null) =>
      typeof entry?.name === "string" ? [[entry.name, typeof entry.value === "string" ? entry.value : ""]] : [],
    ),
  );
}

interface Project {
  id: string;
  title: string;
  values: Values;
}
interface Switch {
  scope_kind: "board" | "project" | "epic";
  scope_id: string;
  mode: string;
}

/** What a variable's value is to a read: null when the read finds none. */
type ValueOf = (values: Values) => string | null;

/** "`key` was `BRD`, `API` in Api and not set in Site.": `value` for every project but the ones in `differ`. */
function wasText(name: string, value: string | null, differ: readonly Project[], valueOf: ValueOf): string {
  const said = (is: string | null) => (is === null ? "not set" : is.trim() === "" ? "blank" : `\`${is}\``);
  const byValue = new Map<string, string[]>();
  for (const project of differ) {
    const is = said(valueOf(project.values));
    byValue.set(is, [...(byValue.get(is) ?? []), project.title]);
  }
  const there = [...byValue].map(([is, titles]) => `${is} in ${listed(titles)}`);
  return `\`${name}\` was ${listed([...(value === null ? [] : [said(value)]), ...there])}.`;
}

interface Settled {
  inputs: Input[];
  /** Read, with a different value in each project and none for all of them. */
  several: string[];
  /** Read, with no value anywhere. */
  none: string[];
  /** The projects where one of the others had another value than its input, or none. */
  other: Project[];
  /** What the values were, wherever one input can't say it: they are gone after this. */
  were: string[];
}

/**
 * What the user has to know, or null: of an automation, which is off there then, or of a `change` that waits for a yes,
 * which can't have one then.
 */
function whatIsWrong(unsafe: string | null, settled: Settled, of: "automation" | "change"): string | null {
  const { several, none, other, were } = settled;
  const say = (text: string) => [text, ...were].join(" ");
  const change = of === "change";
  if (unsafe !== null) {
    const then = change
      ? "Ask for a version that reads inputs instead."
      : "Give it inputs instead, or a `vars` of its own another name, then switch it on.";
    return say(`Variables are gone, and ${unsafe}. ${then}`);
  }
  const missing = [...several, ...none];
  if (missing.length > 0) {
    const why = [
      ...(several.length > 0 ? [`${quoted(several)} had a different value in each project`] : []),
      ...(none.length > 0 ? [`${quoted(none)} had no value`] : []),
    ].join(", and ");
    const then = change
      ? `Ask for a version with a value for ${its(missing)}.`
      : `Fill in ${its(missing)}, then switch it on.`;
    return say(`Variables are gone, and ${why}. ${then}`);
  }
  if (other.length === 0) return null;
  const where = listed(other.map((project) => project.title));
  return say(
    change
      ? `Variables are gone, and one this reads had another value, or none, in ${where}. An input has one value for every project: ask for a version with the right one.`
      : `It is off in ${where}, where a variable it read had another value, or none.`,
  );
}

/** The migration: see the top of the file. It takes the variables away as well. */
export function variablesToInputs(db: Db): void {
  db.exec("ALTER TABLE sail_custom ADD COLUMN off_because TEXT");
  db.exec("ALTER TABLE sail_custom ADD COLUMN off_until_edited INTEGER NOT NULL DEFAULT 0");
  db.exec("ALTER TABLE sail_custom ADD COLUMN gone_variables_json TEXT");
  const setting = db.prepare("SELECT value_json FROM settings WHERE key = 'automationVariables'").get() as
    | { value_json: string }
    | undefined;
  const board = valuesIn(setting?.value_json);
  const projects: Project[] = (
    db.prepare("SELECT id, title, variables_json FROM projects ORDER BY position, id").all() as Array<{
      id: string;
      title: string;
      variables_json: string;
    }>
  ).map(({ id, title, variables_json }) => ({ id, title, values: { ...board, ...valuesIn(variables_json) } }));
  const epics = db.prepare("SELECT id, project_id FROM tasks WHERE kind = 'epic'").all() as Array<{
    id: string;
    project_id: string;
  }>;
  const now = new Date().toISOString();
  const everyName = [...new Set([board, ...projects.map((p) => p.values)].flatMap((values) => Object.keys(values)))];
  const known = new Set(everyName);
  const allWere = everyName.map((name) => {
    const valueOf: ValueOf = (values) => {
      const value = valueIn(values, name);
      return isBlank(value) ? null : value!;
    };
    const value = valueOf(board);
    const differ = projects.filter((p) => valueOf(p.values) !== value);
    return value === null && differ.length === 0 ? `\`${name}\` was blank.` : wasText(name, value, differ, valueOf);
  });

  const rows = db.prepare("SELECT id, action_json, proposal_json FROM sail_custom").all() as Array<{
    id: string;
    action_json: string;
    proposal_json: string | null;
  }>;
  for (const row of rows) {
    const action = parsed(row.action_json) as Action | null;
    // One that says nothing to run reads nothing.
    if (!action || !hasText(action)) continue;
    const key = `custom:${row.id}`;
    const switches = db
      .prepare("SELECT scope_kind, scope_id, mode FROM sail_settings WHERE automation = ? AND mode <> 'inherit'")
      .all(key) as unknown as Switch[];
    const isOn = (mode: string | undefined) => mode === "on" || mode === "preview";
    const modeAt = (kind: Switch["scope_kind"], id: string) =>
      switches.find((s) => s.scope_kind === kind && s.scope_id === id)?.mode;
    const epicsOn = (projectId: string) =>
      epics.filter((epic) => epic.project_id === projectId && isOn(modeAt("epic", epic.id)));
    const runsIn = projects.filter(
      (project) => isOn(modeAt("project", project.id) ?? modeAt("board", "")) || epicsOn(project.id).length > 0,
    );

    /** What the variables an action reads come to as inputs, which hold one value each. */
    const settle = (
      reads: ReadonlyMap<string, boolean>,
      names: ReadonlyMap<string, string>,
      unsafe: string | null,
    ): Settled => {
      const among = runsIn.length > 0 ? runsIn : projects;
      const inputs: Input[] = [];
      const several: string[] = [];
      const none: string[] = [];
      const other = new Set<Project>();
      const were: string[] = [];
      for (const [name, needed] of reads) {
        // A read that can do without takes a blank value for one, and none for none.
        const valueOf: ValueOf = (values) => {
          const value = valueIn(values, name);
          return needed && isBlank(value) ? null : (value ?? null);
        };
        const distinct = (of: readonly Project[]) => [
          ...new Set(of.map((p) => valueOf(p.values)).filter((value) => value !== null)),
        ];
        let found = distinct(among);
        if (needed && found.length === 0) found = distinct(projects);
        const value = valueOf(board) ?? (found.length === 1 ? found[0]! : null);
        if (value === null && found.length > 1) several.push(name);
        else if (value === null && needed) none.push(name);
        const differ = projects.filter((p) => valueOf(p.values) !== value);
        if (differ.length > 0) {
          were.push(wasText(name, value, differ, valueOf));
          for (const project of differ) other.add(project);
        }
        // One that isn't there, and is read as if it may not be, goes on doing without.
        if (value === null && !needed && found.length === 0) continue;
        inputs.push({ name: names.get(name)!, label: labelOf(name), type: "text", default: "", value: value ?? "" });
      }
      return {
        inputs,
        several,
        none,
        other: projects.filter((p) => other.has(p)),
        // Which ones a script reads can't be told where a read of it can't be seen, so every one is named.
        were: unsafe === null ? were : allWere,
      };
    };

    const converted = convert(action, known);
    const settled = settle(converted.reads, converted.names, converted.unsafe);
    const next = converted.unsafe
      ? action
      : { ...converted.action, inputs: [...(action.inputs ?? []), ...settled.inputs] };

    const off = (kind: Switch["scope_kind"], id: string) =>
      db
        .prepare(
          `INSERT INTO sail_settings (scope_kind, scope_id, automation, mode, config_json, updated_at)
           VALUES (?, ?, ?, 'off', '{}', ?)
           ON CONFLICT (scope_kind, scope_id, automation) DO UPDATE SET mode = 'off', updated_at = excluded.updated_at`,
        )
        .run(kind, id, key, now);
    const unusable = converted.unsafe !== null || settled.several.length + settled.none.length > 0;
    if (unusable) {
      for (const at of switches) if (isOn(at.mode)) off(at.scope_kind, at.scope_id);
    } else {
      // Off in a project it doesn't run in either, so that switching it on for the board later leaves that one out.
      for (const project of settled.other) {
        off("project", project.id);
        for (const epic of epicsOn(project.id)) off("epic", epic.id);
      }
    }

    // A change an agent proposed waits beside it, and is converted the same way as far as it can be. Its switches are the
    // automation's, which may be on where its values would be wrong, so it can't be applied then: a new version takes its
    // place. A new automation that waits for its first yes is the automation itself, which `off_because` holds back.
    const proposal = parsed(row.proposal_json) as {
      definition?: { action?: Action } | null;
      blocked?: string;
    } | null;
    if (proposal?.definition?.action && hasText(proposal.definition.action)) {
      const change = convert(proposal.definition.action, known);
      const found = settle(change.reads, change.names, change.unsafe);
      if (!change.unsafe) {
        proposal.definition.action = { ...change.action, inputs: [...(change.action.inputs ?? []), ...found.inputs] };
      }
      const wrong = whatIsWrong(change.unsafe, found, "change");
      if (wrong) proposal.blocked = wrong.replace(/\.$/, "");
    }
    db.prepare(
      `UPDATE sail_custom SET action_json = ?, proposal_json = ?, off_because = ?, off_until_edited = ?,
         gone_variables_json = ? WHERE id = ?`,
    ).run(
      JSON.stringify(next),
      proposal ? JSON.stringify(proposal) : null,
      whatIsWrong(converted.unsafe, settled, "automation"),
      unusable ? 1 : 0,
      converted.left ? JSON.stringify(everyName) : null,
      row.id,
    );
  }

  db.exec("DELETE FROM settings WHERE key = 'automationVariables'");
  db.exec("ALTER TABLE projects DROP COLUMN variables_json");
}

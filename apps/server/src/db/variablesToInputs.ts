import { brandEnv } from "@repo/contracts";
import type { Db } from "./database.ts";

// Automation variables are gone: named values a custom automation read, set for every project with a project's own over
// them. Each one an automation reads becomes an input of it, holding the value. An input has one value, so where a project
// had another one, or none, the automation is switched off, and `off_because` says why until the user has seen to it.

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
  | { kind: "agent"; prompt: string; check?: { body: string } | null }
  | { kind: "shell"; command: string }
  | { kind: "script"; body: string }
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
  /["']vars["']/i,
  // `const { vars } = ctx`, or as a function's parameter.
  /\{(?:[^{}]|\{[^{}]*\})*\bvars\b(?:[^{}]|\{[^{}]*\})*\}\s*(?:=(?!=)|\)|,)/,
];

/** Reads `name`, and says whether it can do without: a read that needs one never ran where it had no value. */
type Rename = (name: string, needed: boolean) => string;

function rewriteScript(body: string, rename: Rename): string {
  const starter = STARTER_TEXT.reduce((text, [was, is]) => text.replace(was, is), body);
  return starter
    .replace(IN_ENV, (_all, name: string) => brandEnv(`INPUT_${rename(name.toLowerCase(), true).toUpperCase()}`))
    .replace(AS_GET, (_all, open: string, mid: string, name: string, end: string) =>
      [open, "inputs", mid, rename(name, false), end].join(""),
    )
    .replace(AS_INDEX, (_all, open: string, mid: string, name: string, end: string) =>
      [open, "inputs", mid, rename(name, !mid.includes("?.")), end].join(""),
    )
    .replace(AS_INDEX_MEMBER, (_all, open: string, mid: string, name: string) =>
      [open, "inputs", mid, rename(name, !mid.includes("?."))].join(""),
    )
    .replace(AS_MEMBER, (_all, open: string, mid: string, name: string) =>
      [open, "inputs", mid, rename(name, !mid.includes("?."))].join(""),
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
function convert(action: Action): {
  action: Action;
  reads: Map<string, boolean>;
  names: Values;
  unsafe: string | null;
} {
  const inputs = action.inputs ?? [];
  const taken = new Set(inputs.map((input) => input.name));
  const reads = new Map<string, boolean>();
  const names: Values = {};
  const rename: Rename = (name, needed) => {
    reads.set(name, needed || (reads.get(name) ?? false));
    if (names[name]) return names[name];
    let next = name;
    for (let n = 2; taken.has(next); n += 1) next = `${name.slice(0, NAME_MAX - `_${n}`.length)}_${n}`;
    taken.add(next);
    names[name] = next;
    return next;
  };
  let next: Action;
  let script = "";
  let tooLong: boolean;
  if (action.kind === "agent") {
    const prompt = rewritePrompt(action.prompt, rename);
    const check = action.check ? { ...action.check, body: rewriteScript(action.check.body, rename) } : action.check;
    script = check?.body ?? "";
    tooLong = prompt.length > PROMPT_MAX || script.length > SCRIPT_MAX;
    next = { ...action, prompt, ...(check === undefined ? {} : { check }) };
  } else if (action.kind === "script") {
    script = rewriteScript(action.body, rename);
    tooLong = script.length > SCRIPT_MAX;
    next = { ...action, body: script };
  } else {
    script = rewriteScript(action.command, rename);
    tooLong = script.length > COMMAND_MAX;
    next = { ...action, command: script };
  }
  const which = action.kind === "agent" ? "check script" : action.kind === "script" ? "script" : "command";
  const unsafe = LEFT.some((left) => left.test(script))
    ? `its ${which} reads them in a way the update couldn't change`
    : tooLong
      ? "it would be too long with the names changed"
      : inputs.length + reads.size > INPUTS_MAX
        ? `it would have more than ${INPUTS_MAX} inputs`
        : null;
  return { action: next, reads, names, unsafe };
}

const has = (values: Values, name: string): boolean => Object.hasOwn(values, name);
const isBlank = (value: string | undefined): boolean => value === undefined || value.trim() === "";

/** A variable's label as an input: `jira_key` is "Jira key". */
const labelOf = (name: string): string => {
  const words = name.replaceAll("_", " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

const quoted = (names: readonly string[]): string => {
  const all = names.map((name) => `\`${name}\``);
  return all.length > 1 ? `${all.slice(0, -1).join(", ")} and ${all.at(-1)}` : (all[0] ?? "");
};
const its = (names: readonly string[]): string => (names.length > 1 ? "its inputs" : "its input");
const listed = (titles: readonly string[]): string =>
  titles.length > 1 ? `${titles.slice(0, -1).join(", ")} and ${titles.at(-1)}` : (titles[0] ?? "");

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

/** The migration: see the top of the file. It takes the variables away as well. */
export function variablesToInputs(db: Db): void {
  db.exec("ALTER TABLE sail_custom ADD COLUMN off_because TEXT");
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

    /** The inputs for what an action reads, and the variables no one value can be found for, or only for some projects. */
    const settle = (reads: ReadonlyMap<string, boolean>, names: Values) => {
      const among = runsIn.length > 0 ? runsIn : projects;
      const inputs: Input[] = [];
      const several: string[] = [];
      const none: string[] = [];
      const other = new Map<string, Project>();
      for (const [name, needed] of reads) {
        // A read that can do without takes a blank value for one, and none for none.
        const missing = (values: Values) => (needed ? isBlank(values[name]) : !has(values, name));
        const found = new Set(among.filter((p) => !missing(p.values)).map((p) => p.values[name]!));
        const value = missing(board) ? (found.size === 1 ? [...found][0]! : null) : board[name]!;
        if (value === null) {
          if (found.size > 1) several.push(name);
          else if (needed) none.push(name);
          // Read as one that isn't there, it goes on doing without.
          else continue;
        } else {
          for (const project of runsIn) {
            if (missing(project.values) || project.values[name] !== value) other.set(project.id, project);
          }
        }
        inputs.push({ name: names[name]!, label: labelOf(name), type: "text", default: "", value: value ?? "" });
      }
      return { inputs, several, none, other: [...other.values()] };
    };

    const converted = convert(action);
    const { inputs, several, none, other } = settle(converted.reads, converted.names);
    const next = converted.unsafe ? action : { ...converted.action, inputs: [...(action.inputs ?? []), ...inputs] };

    let because: string | null = null;
    const off = (kind: Switch["scope_kind"], id: string) =>
      db
        .prepare(
          `INSERT INTO sail_settings (scope_kind, scope_id, automation, mode, config_json, updated_at)
           VALUES (?, ?, ?, 'off', '{}', ?)
           ON CONFLICT (scope_kind, scope_id, automation) DO UPDATE SET mode = 'off', updated_at = excluded.updated_at`,
        )
        .run(kind, id, key, now);
    if (converted.unsafe || several.length + none.length > 0) {
      for (const at of switches) if (isOn(at.mode)) off(at.scope_kind, at.scope_id);
      because = converted.unsafe
        ? `Variables are gone, and ${converted.unsafe}. Give it inputs instead, then switch it on.`
        : several.length > 0
          ? `Variables are gone, and ${quoted(several)} had a different value in each project. Fill in ${its(several)}, then switch it on.`
          : `Variables are gone, and ${quoted(none)} had no value. Fill in ${its(none)}, then switch it on.`;
    } else if (other.length > 0) {
      for (const project of other) {
        off("project", project.id);
        for (const epic of epicsOn(project.id)) off("epic", epic.id);
      }
      const names = [...converted.reads.keys()].filter((name) =>
        other.some((p) => p.values[name] !== inputs.find((i) => i.name === converted.names[name])?.value),
      );
      because = `It is off in ${listed(other.map((p) => p.title))}: ${quoted(names)} had another value there, or none.`;
    }

    // A change an agent proposed waits beside it, and is converted the same way as far as it can be.
    const proposal = parsed(row.proposal_json) as { definition?: { action?: Action } | null } | null;
    if (proposal?.definition?.action && hasText(proposal.definition.action)) {
      const change = convert(proposal.definition.action);
      if (!change.unsafe) {
        proposal.definition.action = {
          ...change.action,
          inputs: [...(change.action.inputs ?? []), ...settle(change.reads, change.names).inputs],
        };
      }
    }
    db.prepare("UPDATE sail_custom SET action_json = ?, proposal_json = ?, off_because = ? WHERE id = ?").run(
      JSON.stringify(next),
      proposal ? JSON.stringify(proposal) : null,
      because,
      row.id,
    );
  }

  db.exec("DELETE FROM settings WHERE key = 'automationVariables'");
  db.exec("ALTER TABLE projects DROP COLUMN variables_json");
}

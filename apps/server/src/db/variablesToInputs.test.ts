import { describe, expect, it, onTestFinished } from "vitest";
import { brandEnv, checkCustomDefinition, CustomAction, CustomTrigger } from "@repo/contracts";
import { migrate, openDatabase } from "./database.ts";
import { createSailCustomRepo } from "./repos/sailCustom.ts";
import { createSql } from "./repos/sql.ts";

const AT = "2026-12-01T09:00:00.000Z";

type Values = Record<string, string>;
const variables = (values: Values) => Object.entries(values).map(([name, value]) => ({ name, value }));
const env = (name: string) => brandEnv(name);

/** An automation of the board before the migration: what it does, a change that waits for a yes, and its switches by scope. */
interface Automation {
  action: unknown;
  proposal?: unknown;
  on?: Record<string, string>;
}

/**
 * Puts a board with these automations, by name, through the migration at once. `projects` has each one's own variables;
 * epic `e1` is in the first. A switch's scope is `board`, a project's title in lower case or `e1`.
 */
function migrated(board: Values, projects: Record<string, Values>, automations: Record<string, Automation>) {
  const db = openDatabase(":memory:", { migrateTo: "110_no_templates.sql" });
  onTestFinished(() => db.close());
  const insert = (table: string, row: Record<string, string | number | null>) => {
    const keys = Object.keys(row);
    db.prepare(`INSERT INTO ${table} (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).run(
      ...Object.values(row),
    );
  };
  const times = { created_at: AT, updated_at: AT };
  if (Object.keys(board).length > 0) {
    insert("settings", { key: "automationVariables", value_json: JSON.stringify(variables(board)) });
  }
  for (const [title, values] of Object.entries(projects)) {
    insert("projects", {
      id: title.toLowerCase(),
      title,
      position: title,
      variables_json: JSON.stringify(variables(values)),
      ...times,
    });
  }
  insert("tasks", {
    id: "e1",
    number: 1,
    project_id: Object.keys(projects)[0]!.toLowerCase(),
    title: "Epic",
    kind: "epic",
    status: "planned",
    position: "a0",
    created_by: "user",
    status_changed_at: AT,
    ...times,
  });
  for (const [name, { action, proposal, on }] of Object.entries(automations)) {
    insert("sail_custom", {
      id: name,
      name,
      trigger_json: JSON.stringify({ kind: "blocker_finished" }),
      filters_json: "{}",
      action_json: JSON.stringify(action),
      proposal_json: proposal ? JSON.stringify(proposal) : null,
      armed_at: AT,
      ...times,
    });
    for (const [scope, mode] of Object.entries(on ?? {})) {
      insert("sail_settings", {
        scope_kind: scope === "board" ? "board" : scope === "e1" ? "epic" : "project",
        scope_id: scope === "board" ? "" : scope,
        automation: `custom:${name}`,
        mode,
        config_json: "{}",
        updated_at: AT,
      });
    }
  }
  migrate(db);
  const rows = db
    .prepare(
      "SELECT id, action_json, proposal_json, off_because, off_until_edited, gone_variables_json FROM sail_custom",
    )
    .all() as Array<Record<string, string | number | null>>;
  const switches = db.prepare("SELECT automation, scope_kind, scope_id, mode FROM sail_settings").all() as Array<
    Record<string, string>
  >;
  const json = (text: unknown) => JSON.parse(String(text));
  const found = new Map(
    rows.map((row) => [
      row.id as string,
      {
        action: json(row.action_json),
        proposal: json(row.proposal_json),
        because: row.off_because as string | null,
        modes: Object.fromEntries(
          switches
            .filter((s) => s.automation === `custom:${row.id}`)
            .map((s) => [s.scope_kind === "board" ? "board" : s.scope_id, s.mode]),
        ),
        untilEdited: row.off_until_edited === 1,
        gone: json(row.gone_variables_json) as string[] | null,
      },
    ]),
  );
  return { db, of: (name: string) => found.get(name)! };
}

const agent = (prompt: string, more: object = {}) => ({ kind: "agent", prompt, ...more });
const script = (language: string, body: string, more: object = {}) => ({ kind: "script", language, body, ...more });
/** A script as the app starts one: the JSON it is sent goes into `ctx`. */
const PARSES: Record<string, string> = {
  python: "ctx = json.load(sys.stdin)\n",
  node: 'const ctx = JSON.parse(require("node:fs").readFileSync(0, "utf8"));\n',
  powershell: "$ctx = [Console]::In.ReadToEnd() | ConvertFrom-Json\n",
  sh: "",
};
const withCtx = (language: string, body: string, more: object = {}) =>
  script(language, `${PARSES[language]}${body}`, more);
const shell = (command: string) => ({ kind: "shell", command });
const input = (name: string, label: string, value: string) => ({ name, label, type: "text", default: "", value });
const ON = { board: "on" };

/** Scripts that read the variable `jira_key`, and what they become. */
const READS: ReadonlyArray<[language: string, before: string, after: string]> = [
  ["python", "k = ctx['vars']['jira_key']", "k = ctx['inputs']['jira_key']"],
  ["python", `k = ctx["vars"].get("jira_key", "")`, `k = ctx["inputs"].get("jira_key", "")`],
  ["python", `k = os.environ["${env("VAR_JIRA_KEY")}"]`, `k = os.environ["${env("INPUT_JIRA_KEY")}"]`],
  ["node", "const k = ctx.vars.jira_key;", "const k = ctx.inputs.jira_key;"],
  ["node", "const k = ctx.vars?.jira_key ?? '';", "const k = ctx.inputs?.jira_key ?? '';"],
  ["node", `const k = ctx["vars"].jira_key;`, `const k = ctx["inputs"].jira_key;`],
  ["node", `const k = process.env.${env("VAR_JIRA_KEY")};`, `const k = process.env.${env("INPUT_JIRA_KEY")};`],
  ["node", "cache[ctx.id] = ctx.vars.jira_key; (a) / b / c;", "cache[ctx.id] = ctx.inputs.jira_key; (a) / b / c;"],
  ["powershell", "$k = $ctx.vars.jira_key", "$k = $ctx.inputs.jira_key"],
  // Inside a string's expression it is code as well.
  ["python", `print(f"{{x}} {ctx['vars']['jira_key']}")`, `print(f"{{x}} {ctx['inputs']['jira_key']}")`],
  ["node", "run(/[\"'`]/, `a ${ctx.vars.jira_key}`);", "run(/[\"'`]/, `a ${ctx.inputs.jira_key}`);"],
  ["powershell", '"Key $($ctx.vars.jira_key)"', '"Key $($ctx.inputs.jira_key)"'],
  ["powershell", `$k = $env:${env("VAR_jira_key")}`, `$k = $env:${env("INPUT_JIRA_KEY")}`],
  ["sh", `echo "$${env("VAR_JIRA_KEY")}"`, `echo "$${env("INPUT_JIRA_KEY")}"`],
  ["sh", `echo "\${${env("VAR_JIRA_KEY")}:-none}"`, `echo "\${${env("INPUT_JIRA_KEY")}:-none}"`],
];

/** Ways a script has what it was sent under another name, and reads the variable NAME off it. */
const OTHER_NAMES: ReadonlyArray<[language: string, parse: string, get: string]> = [
  ["python", "data = json.load(sys.stdin)", `data["vars"]["NAME"]`],
  ["python", "data = json.loads(sys.stdin.read())  # what it was sent", `data["vars"].get("NAME")`],
  ["node", 'const data = JSON.parse(require("node:fs").readFileSync(0, "utf8"));', "data.vars.NAME"],
  ["node", 'const data = JSON.parse(fs.readFileSync("/dev/stdin").toString());', `data["vars"].NAME`],
  ["powershell", "$data = [Console]::In.ReadToEnd() | ConvertFrom-Json", "$data.vars.NAME"],
];

const files = "ansible-playbook -e @prod.vars.yml && . ./.vars && cat .vars.json /etc/app.vars";
/** What only looks like a read, by where it is. */
const LOOKALIKES: ReadonlyArray<[where: string, action: object]> = [
  ["a command", shell(files)],
  ["a shell script", script("sh", files)],
  ["a shell script that uses jq", script("sh", "jq .name x.json\ncp prod.vars.yml $D/.vars.d")],
  ["a Python script", script("python", "run(['ansible-playbook', '-e', '@prod.vars.yml'])")],
  ["a Node script", script("node", 'readFileSync("prod.vars.json")')],
  ["a PowerShell script", script("powershell", "Get-Content prod.vars.env")],
  ["a command, with ctx in the name", shell("ansible-playbook -e @ctx.vars.yml")],
  ["a Python script, with ctx in the name", withCtx("python", "run(['-e', '@ctx.vars.yml'])")],
  [
    "a Node script, with its name for what it was sent in the file's",
    script(
      "node",
      'const data = JSON.parse(readFileSync(0));\nread("data.vars.json"); read(`${data.id}/data.vars.yml`);',
    ),
  ],
  ["a PowerShell script, with ctx in the name", withCtx("powershell", 'Get-Content ctx.vars.yml, "ctx.vars.json"')],
  ["a comment", withCtx("node", "run(ctx.id); // was ctx.vars.key, see ctx.vars.json")],
];

/** Scripts where `vars.region` may be the script's own. */
const MAYBE_ITS_OWN: ReadonlyArray<[language: string, body: string]> = [
  ["node", "const r = config.vars.region;"],
  ["node", 'const ctx = JSON.parse(readFileSync(0, "utf8"));\nconst r = config.vars.region + ctx.inputs.x;'],
  ["node", 'const r = config["vars"]["region"];'],
  ["node", "const r = config.ctx.vars.region;"],
  ["node", `${PARSES.node}const r = $ctx.vars.region;`],
  ["node", 'const c = JSON.parse(readFileSync("config.json", "utf8"));\nconst r = c.vars.region;'],
  ["node", "const c = JSON.parse(readFileSync(0)).config;\nconst r = c.vars.region;"],
  ["node", "let c = JSON.parse(readFileSync(0));\nc = load();\nconst r = c.vars.region;"],
  ["node", "const c = JSON.parse(readFileSync(0));\nfor (const c of all) print(c.vars.region);"],
  ["python", "r = config['vars'].get('region')"],
  ["powershell", "$r = $config.vars.region"],
  ["sh", "r=$(jq -r .vars.region config.json)"],
  ["node", 'const ctx = JSON.parse(readFileSync("config.json"));\nrun(ctx.vars.region);'],
  ["node", `${PARSES.node}function go(ctx) { run(ctx.vars.region); }`],
  ["node", `${PARSES.node}all.map(({ id }, ctx) => run(ctx.vars.region));`],
  ["node", `${PARSES.node}all.map((\n  id = f(),\n  ctx,\n) => run(ctx.vars.region));`],
  ["node", `${PARSES.node}class A { go(ctx) { run(ctx.vars.region); } }`],
  ["node", `${PARSES.node}{ const { ctx } = load(); run(ctx.vars.region); }`],
  ["node", "let ctx = JSON.parse(readFileSync(0));\n({ctx} = config);\nrun(ctx.vars.region);"],
  ["node", "let ctx = JSON.parse(readFileSync(0));\n[, [ctx]] = config;\nrun(ctx.vars.region);"],
  ["node", `${PARSES.node}for (const { a, ctx } of all) run(ctx.vars.region);`],
  ["node", `${PARSES.node}if (ok(1)) /ctx.vars.region/.test(text);`],
  ["python", `${PARSES.python}(a, ctx) = load()\nrun(ctx['vars']['region'])`],
  ["powershell", `${PARSES.powershell}Get-Config -OutVariable ctx\nrun $ctx.vars.region`],
  ["sh", "r=$(jq -r '. as $data | $data.vars | .region')"],
  ["sh", "r=$(jq -r '. as $data | $data.vars.region')"],
  ["node", "const { vars: { region } } = ctx;"],
  ["node", `// ${PARSES.node}run(ctx.vars.region);`],
  ["python", `${PARSES.python}def go(a, ctx):\n  run(ctx['vars']['region'])`],
  ["python", `${PARSES.python}ctx, more = load()\nrun(ctx['vars']['region'])`],
  ["python", `${PARSES.python}with load() as ctx:\n  run(ctx['vars']['region'])`],
  ["powershell", `${PARSES.powershell}$Ctx = Get-Config\nrun $ctx.vars.region`],
  ["powershell", `${PARSES.powershell}function Go($ctx) { run $ctx.vars.region }`],
  // A string's text, where what it is for can't be told.
  ["node", `${PARSES.node}log("ctx.vars.region");`],
  ["powershell", `${PARSES.powershell}"Is $ctx.vars.region"`],
  // One this can't take apart: a string that doesn't end.
  ["node", `${PARSES.node}run(ctx.vars.region, "`],
];

/** Reads that can't be made an input's. */
const UNCHANGEABLE: ReadonlyArray<[what: string, language: string, body: string]> = [
  ["the whole of them", "node", "const v = ctx.vars;"],
  ["a name made as it runs", "python", "print(ctx['vars'][name])"],
  ["taken apart", "node", "const { vars } = ctx;"],
  ["a dictionary's get", "python", "print(data.get('vars', {}).get('key'))"],
  ["an environment name made as it runs", "python", `os.environ["${env("VAR_")}" + name]`],
  ["a template literal", "node", "const k = ctx[`vars`].key;"],
  ["a jq filter", "sh", "jq -r '{vars} | .[] | .key'"],
  ["a property by its name", "powershell", "$ctx | Select-Object -ExpandProperty vars"],
  ["a search of the environment", "sh", "env | grep '_VAR_'"],
];

describe("automation variables become inputs (111)", () => {
  it("rewrites each read of one, and leaves the automation as it was switched", () => {
    const own = { name: "days", label: "Days", type: "number", default: "7", value: "14" };
    const { db, of } = migrated(
      { jira_key: "SHOP", team: "core", board_id: "7", days: "3", constructor: "BRD", unused: "x" },
      { Shop: {} },
      {
        prompt: {
          action: agent("Triage {{vars.jira_key}} and {{ vars.jira_key }} in {{project.name}}"),
          on: ON,
        },
        none: { action: agent("Say {{task.title}}"), on: ON },
        command: { action: shell(`./ping.sh "$${env("VAR_TEAM")}"`) },
        check: {
          action: agent("Look for {{vars.team}}", {
            check: { language: "python", body: `${PARSES.python}print(ctx['vars']['board_id'])`, timeoutSeconds: 60 },
          }),
        },
        taken: { action: agent("{{inputs.days}} {{vars.days}}", { inputs: [own] }) },
        // A name every object has.
        constructor: { action: agent("Say {{vars.constructor}} and {{vars.constructor}}"), on: ON },
        beside: { action: withCtx("node", "load('prod.vars.yml', ctx.vars.jira_key)") },
        ...Object.fromEntries(
          READS.map(([language, body], i) => [`read ${i}`, { action: withCtx(language, body), on: ON }]),
        ),
      },
    );
    const prompt = of("prompt");
    expect(prompt).toMatchObject({
      action: {
        prompt: "Triage {{inputs.jira_key}} and {{ inputs.jira_key }} in {{project.name}}",
        inputs: [input("jira_key", "Jira key", "SHOP")],
      },
      because: null,
      modes: ON,
      untilEdited: false,
    });
    // What it leaves is a definition the board takes.
    const trigger = CustomTrigger.parse({ kind: "blocker_finished" });
    const action = CustomAction.parse(prompt.action);
    expect(checkCustomDefinition({ trigger, filters: { labels: [], epicTasks: true }, action })).toBeNull();

    expect(of("none")).toMatchObject({ action: agent("Say {{task.title}}"), because: null, modes: ON });
    expect(of("command").action).toMatchObject({
      command: `./ping.sh "$${env("INPUT_TEAM")}"`,
      inputs: [input("team", "Team", "core")],
    });
    expect(of("check").action).toMatchObject({
      prompt: "Look for {{inputs.team}}",
      check: { body: `${PARSES.python}print(ctx['inputs']['board_id'])`, timeoutSeconds: 60 },
      inputs: [input("team", "Team", "core"), input("board_id", "Board id", "7")],
    });
    expect(of("taken").action).toMatchObject({
      prompt: "{{inputs.days}} {{inputs.days_2}}",
      inputs: [own, input("days_2", "Days", "3")],
    });
    expect(createSailCustomRepo(createSql(db)).get("constructor")!.action).toMatchObject({
      prompt: "Say {{inputs.constructor}} and {{inputs.constructor}}",
      inputs: [input("constructor", "Constructor", "BRD")],
    });
    expect(of("beside").action.body).toBe(`${PARSES.node}load('prod.vars.yml', ctx.inputs.jira_key)`);
    for (const [i, [language, before, after]] of READS.entries()) {
      const { action: now, because, modes } = of(`read ${i}`);
      expect({ of: `${language}: ${before}`, body: now.body, inputs: now.inputs, because, modes }).toEqual({
        of: `${language}: ${before}`,
        body: `${PARSES[language]}${after}`,
        inputs: [input("jira_key", "Jira key", "SHOP")],
        because: null,
        modes: ON,
      });
    }

    expect(db.prepare("SELECT 1 FROM settings WHERE key = 'automationVariables'").get()).toBeUndefined();
    const columns = db.prepare("PRAGMA table_info(projects)").all() as Array<{ name: string }>;
    expect(columns.map((c) => c.name)).not.toContain("variables_json");
  });

  it("rewrites a read off any name for what the script was sent, also of a variable called like a file's ending", () => {
    const called = ["jira_key", "env", "json", "local"];
    const cases = OTHER_NAMES.flatMap(([language, parse, get]) =>
      called.map((name) => {
        const body = (from: string) => `${parse}\n${get.replace("vars", from).replace("NAME", name)}`;
        return { name, language, before: body("vars"), after: body("inputs") };
      }),
    );
    const { of } = migrated(
      Object.fromEntries(called.map((name) => [name, "SHOP"])),
      { Shop: {} },
      {
        ...Object.fromEntries(cases.map((c, i) => [`case ${i}`, { action: script(c.language, c.before), on: ON }])),
        ctx: { action: withCtx("node", 'run(ctx.vars.env, ctx["vars"]["env"]);') },
      },
    );
    for (const [i, { name, language, before, after }] of cases.entries()) {
      const { action, because, modes } = of(`case ${i}`);
      expect({ language, before, name, body: action.body, because, modes, value: action.inputs[0].value }).toEqual({
        language,
        before,
        name: action.inputs[0].name,
        body: after,
        because: null,
        modes: ON,
        value: "SHOP",
      });
    }
    expect(of("ctx").action).toMatchObject(withCtx("node", 'run(ctx.inputs.env, ctx["inputs"]["env"]);'));
  });

  it("leaves text that only looks like a read, and its switches, exactly as they are, with variables or without", () => {
    const words = script("sh", "# needs these env vars\nansible --extra-vars x=1\necho $MY_VAR_X");
    const automations = Object.fromEntries(
      [...LOOKALIKES, ["a comment, a flag and a longer name", words] as const].map(([where, action]) => [
        where,
        { action, on: ON },
      ]),
    );
    for (const board of [{}, { key: "BRD" }] as Values[]) {
      const { of } = migrated(board, { Shop: {} }, automations);
      for (const [where, { action }] of Object.entries(automations)) {
        const { action: after, because, modes } = of(where);
        expect({ where, after, because, modes }).toEqual({
          where,
          after: { ...action, inputs: [] },
          because: null,
          modes: ON,
        });
      }
    }
  });

  it("takes away what the app itself started a script with about variables, which isn't a read", () => {
    const lines = (...text: string[]) => text.join("\n");
    const named = (name: string) => `$${env(name)}`;
    const { of } = migrated(
      {},
      { Shop: {} },
      {
        node: {
          action: script(
            "node",
            lines(
              "// The context arrives as JSON on stdin, read here into ctx: { automation, project: { id }, inputs, vars, task, pr }.",
              "// vars are the project's variables (Settings › Sail). Reading one by name means it won't run where that has no value.",
              `console.log("Variables:", ctx.vars, "Inputs:", ctx.inputs);`,
              `console.log(process.env.${env("VARIANT")});`,
            ),
          ),
          on: ON,
        },
        sh: {
          action: script(
            "sh",
            `# Each variable is ${named("VAR_<NAME>")} and each input ${named("INPUT_<NAME>")}; naming a variable means it won't run where it has no value.\necho hi`,
          ),
        },
        own: { action: script("node", "const vars = 1;") },
      },
    );
    expect(of("node")).toMatchObject({
      because: null,
      modes: ON,
      action: {
        body: lines(
          "// The context arrives as JSON on stdin, read here into ctx: { automation, project: { id }, inputs, task, pr }.",
          `console.log("Inputs:", ctx.inputs);`,
          `console.log(process.env.${env("VARIANT")});`,
        ),
      },
    });
    expect(of("sh")).toMatchObject({
      because: null,
      action: { body: `# Each input is ${named("INPUT_<NAME>")}.\necho hi` },
    });
    expect(of("own").because).toBeNull();
  });

  it("switches off a script it can't change, as written, until it is edited", () => {
    const scripts = [
      ...UNCHANGEABLE.map(([what, language, body]) => [what, script(language, body)] as const),
      // The same name as a variable of the board's tells nothing.
      ...MAYBE_ITS_OWN.map(([language, body]) => [`${language}: ${body}`, script(language, body)] as const),
    ];
    const { of } = migrated(
      { key: "BRD", region: "EU" },
      { Shop: {} },
      Object.fromEntries(scripts.map(([what, action]) => [what, { action, on: ON }])),
    );
    for (const [what, action] of scripts) {
      expect({ what, ...of(what) }).toEqual({
        what,
        action,
        proposal: null,
        because: expect.stringMatching(
          /its script reads them in a way the update couldn't change\. .* `key` was `BRD`\. `region` was `EU`\.$/,
        ),
        modes: { board: "off" },
        untilEdited: true,
        gone: ["key", "region"],
      });
    }
  });

  it("switches an automation off wherever its one value for every project would be another than before", () => {
    const reads = (name: string) => shell(`echo $${env(`VAR_${name.toUpperCase()}`)}`);
    const orNone = (name: string) => withCtx("python", `print(ctx["vars"].get("${name}", "none"))`);
    const { of } = migrated(
      { key: "BRD" },
      {
        Api: { key: "API", shared: "ONE", split: "ONE", constructor: "API" },
        Blog: { shared: "ONE", split: "TWO", extra: "x" },
        Site: { key: " " },
      },
      {
        board: { action: reads("key"), on: { board: "preview" } },
        // So that switching it on later leaves those projects out.
        "board, switched off": { action: reads("key") },
        "board, in an epic": { action: reads("key"), on: { e1: "on" } },
        shared: { action: reads("shared"), on: ON },
        "where it runs": { action: reads("split"), on: { api: "on" } },
        several: { action: reads("split"), on: { api: "on", blog: "preview" } },
        none: { action: agent("{{vars.a}} {{vars.b}}"), on: ON },
        // Reads that can do without a value.
        "there elsewhere": { action: orNone("extra"), on: { api: "on" } },
        "there nowhere": { action: orNone("missing"), on: ON },
        // A name every object has, which is no value where it isn't set.
        constructor: { action: agent("Say {{vars.constructor}}"), on: ON },
      },
    );
    const settled = (name: string) => {
      const { action, modes, untilEdited } = of(name);
      return { values: action.inputs.map((i: { value: string }) => i.value), modes, untilEdited };
    };
    const is = (values: string[], modes: Record<string, string>, untilEdited = false) => ({
      values,
      modes,
      untilEdited,
    });

    expect(settled("board")).toEqual(is(["BRD"], { board: "preview", api: "off", site: "off" }));
    expect(of("board").because).toBe(
      "It is off in Api and Site, where a variable it read had another value, or none. `key` was `BRD`, `API` in Api and not set in Site.",
    );
    expect(settled("board, switched off")).toEqual(is(["BRD"], { api: "off", site: "off" }));
    expect(settled("board, in an epic")).toEqual(is(["BRD"], { api: "off", site: "off", e1: "off" }));
    expect(settled("shared")).toEqual(is(["ONE"], { board: "on", site: "off" }));
    expect(settled("where it runs")).toEqual(is(["ONE"], { api: "on", blog: "off", site: "off" }));
    expect(settled("several")).toEqual(is([""], { api: "off", blog: "off" }, true));
    expect(of("several").because).toContain("`split` had a different value in each project");
    expect(settled("none")).toEqual(is(["", ""], { board: "off" }, true));
    expect(of("none").because).toContain("`a` and `b` had no value");
    expect(settled("there elsewhere")).toEqual(is([], { api: "on", blog: "off" }));
    expect(settled("there nowhere")).toEqual(is([], { board: "on" }));
    expect(of("there nowhere").because).toBeNull();
    expect(settled("constructor")).toEqual(is(["API"], { board: "on", blog: "off", site: "off" }));
  });

  it("converts a change that waits for a yes, and blocks the yes where it would run with a wrong value", () => {
    const change = (action: unknown) => ({
      action: agent("Say hi"),
      proposal: { definition: { name: "Sync", action }, note: "Better" },
      on: ON,
    });
    const asks = (name: string) => agent(`Say {{vars.${name}}}`);
    const unsafe = script("node", "const v = ctx.vars;");
    const { of } = migrated(
      { same: "BRD", key: "BRD" },
      { Api: { key: "API", split: "ONE" }, Blog: { split: "TWO" } },
      {
        fine: change(asks("same")),
        "another value": change(asks("key")),
        several: change(asks("split")),
        none: change(asks("missing")),
        unsafe: change(unsafe),
        "its first yes": { action: asks("split"), proposal: { definition: null, note: "" } },
      },
    );
    expect(of("fine").proposal).toEqual({
      definition: { name: "Sync", action: agent("Say {{inputs.same}}", { inputs: [input("same", "Same", "BRD")] }) },
      note: "Better",
    });
    expect(of("another value").proposal).toMatchObject({
      definition: { action: { inputs: [input("key", "Key", "BRD")] } },
      note: "Better",
      blocked: expect.stringContaining("had another value, or none, in Api"),
    });
    expect(of("several").proposal.blocked).toContain("`split` had a different value in each project");
    expect(of("none").proposal.blocked).toContain("`missing` had no value");
    expect(of("unsafe").proposal).toMatchObject({
      definition: { action: unsafe },
      blocked: expect.stringContaining("Ask for a version that reads inputs instead"),
    });
    // The automation itself goes on as it was: only the change can't be taken.
    for (const name of ["fine", "another value", "several", "none", "unsafe"]) {
      expect({ name, ...of(name) }).toMatchObject({ name, because: null, modes: ON, untilEdited: false });
    }
    // One that was never switched on is held back itself, and says why.
    expect(of("its first yes")).toMatchObject({
      proposal: { definition: null, note: "" },
      because: expect.stringContaining("`split` was `ONE` in Api and `TWO` in Blog."),
      untilEdited: true,
    });
  });
});

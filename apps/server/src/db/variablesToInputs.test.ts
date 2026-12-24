import { afterEach, describe, expect, it } from "vitest";
import { brandEnv, checkCustomDefinition, CustomAction, CustomTrigger } from "@repo/contracts";
import { type Db, migrate, openDatabase } from "./database.ts";
import { createSailCustomRepo } from "./repos/sailCustom.ts";
import { createSql } from "./repos/sql.ts";

const AT = "2026-12-01T09:00:00.000Z";
const dbs: Db[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

type Values = Record<string, string>;
const variables = (values: Values) => Object.entries(values).map(([name, value]) => ({ name, value }));
const env = (name: string) => brandEnv(name);

/** A board as it was before the migration, with a project for each of `projects` and its own variables. */
function boardWith(board: Values, projects: Record<string, Values> = { Shop: {} }) {
  const db = openDatabase(":memory:", { migrateTo: "110_no_templates.sql" });
  dbs.push(db);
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
  const on = (scope: string, mode: string, kind = "project") =>
    insert("sail_settings", {
      scope_kind: scope === "" ? "board" : kind,
      scope_id: scope,
      automation: "custom:c1",
      mode,
      config_json: "{}",
      updated_at: AT,
    });
  const custom = (action: unknown, proposal: unknown = null) =>
    insert("sail_custom", {
      id: "c1",
      name: "Sync",
      trigger_json: JSON.stringify({ kind: "blocker_finished" }),
      filters_json: "{}",
      action_json: JSON.stringify(action),
      proposal_json: proposal ? JSON.stringify(proposal) : null,
      armed_at: AT,
      ...times,
    });
  const read = () => {
    migrate(db);
    const row = db.prepare("SELECT action_json, proposal_json, off_because FROM sail_custom").get() as {
      action_json: string;
      proposal_json: string | null;
      off_because: string | null;
    };
    const modes = Object.fromEntries(
      (
        db.prepare("SELECT scope_kind, scope_id, mode FROM sail_settings").all() as Array<{
          scope_kind: string;
          scope_id: string;
          mode: string;
        }>
      ).map((s) => [s.scope_kind === "board" ? "board" : s.scope_id, s.mode]),
    );
    return {
      action: JSON.parse(row.action_json),
      proposal: JSON.parse(row.proposal_json ?? "null"),
      because: row.off_because,
      modes,
    };
  };
  return { db, insert, on, custom, read };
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

describe("a variable an automation reads", () => {
  it("becomes an input holding its value, in a prompt", () => {
    const b = boardWith({ jira_key: "SHOP", unused: "x" });
    b.custom(agent("Triage {{vars.jira_key}} and {{ vars.jira_key }} in {{project.name}}"));
    b.on("", "on");
    const { action, because, modes } = b.read();
    expect(action.prompt).toBe("Triage {{inputs.jira_key}} and {{ inputs.jira_key }} in {{project.name}}");
    expect(action.inputs).toEqual([input("jira_key", "Jira key", "SHOP")]);
    expect(because).toBeNull();
    expect(modes).toEqual({ board: "on" });
    // What it leaves is a definition the board takes.
    const trigger = CustomTrigger.parse({ kind: "blocker_finished" });
    const definition = { trigger, filters: { labels: [], epicTasks: true }, action: CustomAction.parse(action) };
    expect(checkCustomDefinition(definition)).toBeNull();
  });

  it.each([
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
  ])("is read as an input in %s: %s", (language, before, after) => {
    const b = boardWith({ jira_key: "SHOP" });
    b.custom(withCtx(language, before));
    b.on("", "on");
    const { action, because } = b.read();
    expect(action.body).toBe(`${PARSES[language]}${after}`);
    expect(action.inputs).toEqual([input("jira_key", "Jira key", "SHOP")]);
    expect(because).toBeNull();
  });

  it.each([
    ["python", "data = json.load(sys.stdin)", `data["vars"]["NAME"]`],
    ["python", "data = json.loads(sys.stdin.read())  # what it was sent", `data["vars"].get("NAME")`],
    ["node", 'const data = JSON.parse(require("node:fs").readFileSync(0, "utf8"));', "data.vars.NAME"],
    ["node", 'const data = JSON.parse(fs.readFileSync("/dev/stdin").toString());', `data["vars"].NAME`],
    ["powershell", "$data = [Console]::In.ReadToEnd() | ConvertFrom-Json", "$data.vars.NAME"],
  ])(
    "is read as an input off any name for stdin's JSON, whatever it is called, in %s: %s %s",
    (language, parse, get) => {
      for (const name of ["jira_key", "env", "json", "local"]) {
        const b = boardWith({ [name]: "SHOP" });
        const body = (from: string) => `${parse}\n${get.replace("vars", from).replace("NAME", name)}`;
        b.custom(script(language, body("vars")));
        b.on("", "on");
        const { action, because, modes } = b.read();
        expect(action.body).toBe(body("inputs"));
        expect(action.inputs).toMatchObject([{ name, value: "SHOP" }]);
        expect({ because, modes }).toEqual({ because: null, modes: { board: "on" } });
      }
    },
  );

  it("is read as an input off ctx when it is called like a file's ending", () => {
    const b = boardWith({ env: "live" });
    b.custom(withCtx("node", 'run(ctx.vars.env, ctx["vars"]["env"]);'));
    expect(b.read().action).toMatchObject(withCtx("node", 'run(ctx.inputs.env, ctx["inputs"]["env"]);'));
  });

  it("is read as an input in a command and in a check script", () => {
    const command = boardWith({ team: "core" });
    command.custom(shell(`./ping.sh "$${env("VAR_TEAM")}"`));
    expect(command.read().action).toMatchObject({
      command: `./ping.sh "$${env("INPUT_TEAM")}"`,
      inputs: [input("team", "Team", "core")],
    });
    const check = boardWith({ team: "core", board_id: "7" });
    check.custom(
      agent("Look for {{vars.team}}", {
        check: { language: "python", body: `${PARSES.python}print(ctx['vars']['board_id'])`, timeoutSeconds: 60 },
      }),
    );
    expect(check.read().action).toMatchObject({
      prompt: "Look for {{inputs.team}}",
      check: { body: `${PARSES.python}print(ctx['inputs']['board_id'])`, timeoutSeconds: 60 },
      inputs: [input("team", "Team", "core"), input("board_id", "Board id", "7")],
    });
  });

  it("gets a number when an input has its name already", () => {
    const b = boardWith({ days: "3" });
    const own = { name: "days", label: "Days", type: "number", default: "7", value: "14" };
    b.custom(agent("{{inputs.days}} {{vars.days}}", { inputs: [own] }));
    expect(b.read().action).toMatchObject({
      prompt: "{{inputs.days}} {{inputs.days_2}}",
      inputs: [own, input("days_2", "Days", "3")],
    });
  });

  it.each([
    ["for the board", { constructor: "BRD" }, {}],
    ["in its project only", {}, { constructor: "BRD" }],
  ])("may be called constructor, set %s", (_where, board: Values, own: Values) => {
    const b = boardWith(board, { Api: own });
    b.custom(agent("Say {{vars.constructor}} and {{vars.constructor}}"));
    b.on("", "on");
    const { because, modes } = b.read();
    expect(createSailCustomRepo(createSql(b.db)).get("c1")!.action).toMatchObject({
      prompt: "Say {{inputs.constructor}} and {{inputs.constructor}}",
      inputs: [input("constructor", "Constructor", "BRD")],
    });
    expect({ because, modes }).toEqual({ because: null, modes: { board: "on" } });
  });

  it("called constructor has no value where it has none", () => {
    const b = boardWith({}, { Api: { constructor: "API" }, Blog: {} });
    b.custom(agent("Say {{vars.constructor}}"));
    b.on("", "on");
    const { action, because, modes } = b.read();
    expect(action.inputs).toEqual([input("constructor", "Constructor", "API")]);
    expect(modes).toEqual({ board: "on", blog: "off" });
    expect(because).toContain("`constructor` was `API` and not set in Blog.");
  });

  it("leaves an automation that reads none as it was, and takes the variables away", () => {
    const b = boardWith({ team: "core" });
    const action = agent("Say {{task.title}}");
    b.custom(action);
    b.on("", "on");
    expect(b.read()).toMatchObject({ action, because: null, modes: { board: "on" } });
    expect(b.db.prepare("SELECT 1 FROM settings WHERE key = 'automationVariables'").get()).toBeUndefined();
    const columns = b.db.prepare("PRAGMA table_info(projects)").all() as Array<{ name: string }>;
    expect(columns.map((c) => c.name)).not.toContain("variables_json");
  });
});

describe("a variable with more than one value", () => {
  const read = shell(`echo $${env("VAR_KEY")}`);

  it("keeps the board's, and is switched off in a project with another value or a blank one", () => {
    const b = boardWith({ key: "BRD" }, { Api: { key: "API" }, Blog: {}, Site: { key: " " } });
    b.custom(read);
    b.on("", "preview");
    const { action, because, modes } = b.read();
    expect(action.inputs[0].value).toBe("BRD");
    expect(modes).toEqual({ board: "preview", api: "off", site: "off" });
    expect(because).toBe(
      "It is off in Api and Site, where a variable it read had another value, or none. `key` was `BRD`, `API` in Api and not set in Site.",
    );
  });

  it("is switched off there too when the automation is off, so switching it on later leaves that project out", () => {
    const b = boardWith({ key: "BRD" }, { Api: { key: "API" }, Blog: {} });
    b.custom(read);
    const { action, because, modes } = b.read();
    expect(action.inputs[0].value).toBe("BRD");
    expect(modes).toEqual({ api: "off" });
    expect(because).toContain("`API` in Api");
  });

  it("takes the one value its projects share when the board has none, off where there is none", () => {
    const b = boardWith({}, { Api: { key: "ONE" }, Blog: { key: "ONE" }, Site: {} });
    b.custom(read);
    b.on("", "on");
    const { action, modes } = b.read();
    expect(action.inputs[0].value).toBe("ONE");
    expect(modes).toEqual({ board: "on", site: "off" });
  });

  it("takes the value of the projects it runs in, off in the others", () => {
    const b = boardWith({}, { Api: { key: "ONE" }, Blog: { key: "TWO" } });
    b.custom(read);
    b.on("api", "on");
    const { action, because, modes } = b.read();
    expect(action.inputs[0].value).toBe("ONE");
    expect(modes).toEqual({ api: "on", blog: "off" });
    expect(because).toBe(
      "It is off in Blog, where a variable it read had another value, or none. `key` was `ONE` and `TWO` in Blog.",
    );
  });

  it("is switched off everywhere when its projects differ and the board has none", () => {
    const b = boardWith({}, { Api: { key: "ONE" }, Blog: { key: "TWO" } });
    b.custom(read);
    b.on("api", "on");
    b.on("blog", "preview");
    const { action, because, modes } = b.read();
    expect(action.inputs[0].value).toBe("");
    expect(modes).toEqual({ api: "off", blog: "off" });
    expect(because).toBe(
      "Variables are gone, and `key` had a different value in each project. Fill in its input, then switch it on. `key` was `ONE` in Api and `TWO` in Blog.",
    );
  });

  it("is switched off when nothing has a value", () => {
    const b = boardWith({});
    b.custom(agent("{{vars.a}} {{vars.b}}"));
    b.on("", "on");
    const { because, modes } = b.read();
    expect(modes).toEqual({ board: "off" });
    expect(because).toBe("Variables are gone, and `a` and `b` had no value. Fill in its inputs, then switch it on.");
  });

  it("says which had several values and which had none", () => {
    const b = boardWith({}, { Api: { a: "ONE" }, Blog: { a: "TWO" } });
    b.custom(agent("{{vars.a}} {{vars.b}}"));
    b.on("", "on");
    expect(b.read().because).toBe(
      "Variables are gone, and `a` had a different value in each project, and `b` had no value. Fill in its inputs, then switch it on. `a` was `ONE` in Api and `TWO` in Blog.",
    );
  });

  it("is off where a value it can do without is there, when it runs where it isn't", () => {
    const b = boardWith({}, { Api: {}, Blog: { extra: "x" } });
    b.custom(withCtx("python", `print(ctx["vars"].get("extra", "none"))`));
    b.on("api", "on");
    const { action, because, modes } = b.read();
    expect(action.inputs).toEqual([]);
    expect(modes).toEqual({ api: "on", blog: "off" });
    expect(because).toContain("`extra` was `x` in Blog.");
  });

  it("goes on doing without one it only reads when it is there", () => {
    const b = boardWith({});
    b.custom(withCtx("python", `print(ctx["vars"].get("extra", "none"))`));
    b.on("", "on");
    const { action, because, modes } = b.read();
    expect(action).toMatchObject({ ...withCtx("python", `print(ctx["inputs"].get("extra", "none"))`), inputs: [] });
    expect(because).toBeNull();
    expect(modes).toEqual({ board: "on" });
  });

  it("switches an epic of its own off with its project", () => {
    const b = boardWith({ key: "BRD" }, { Api: { key: "API" } });
    b.insert("tasks", {
      id: "e1",
      number: 1,
      project_id: "api",
      title: "Epic",
      kind: "epic",
      status: "planned",
      position: "a0",
      created_by: "user",
      status_changed_at: AT,
      created_at: AT,
      updated_at: AT,
    });
    b.custom(read);
    b.on("e1", "on", "epic");
    expect(b.read().modes).toEqual({ api: "off", e1: "off" });
  });
});

describe("text that only looks like a read", () => {
  const files = "ansible-playbook -e @prod.vars.yml && . ./.vars && cat .vars.json /etc/app.vars";

  it.each([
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
  ])("is left exactly as it is, and so are the switches: %s", (_what, action) => {
    for (const board of [{}, { key: "BRD" }] as Values[]) {
      const b = boardWith(board);
      b.custom(action);
      b.on("", "on");
      const { action: after, because, modes } = b.read();
      expect({ after, because, modes }).toEqual({
        after: { ...action, inputs: [] },
        because: null,
        modes: { board: "on" },
      });
    }
  });

  it.each([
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
  ])("is left as it is where it may be the script's own, and the automation is off, in %s: %s", (language, body) => {
    // The same name as a variable of the board's tells nothing.
    const b = boardWith({ region: "EU" });
    const action = script(language, body);
    b.custom(action);
    b.on("", "on");
    expect(b.read()).toMatchObject({ action, modes: { board: "off" }, because: expect.stringContaining("its script") });
  });

  it("doesn't hide a read beside it", () => {
    const node = boardWith({ key: "BRD" });
    node.custom(withCtx("node", "load('prod.vars.yml', ctx.vars.key)"));
    expect(node.read().action).toMatchObject({
      ...withCtx("node", "load('prod.vars.yml', ctx.inputs.key)"),
      inputs: [input("key", "Key", "BRD")],
    });
  });
});

describe("a read the update can't change", () => {
  it.each([
    ["the whole of them", "node", "const v = ctx.vars;"],
    ["a name made as it runs", "python", "print(ctx['vars'][name])"],
    ["taken apart", "node", "const { vars } = ctx;"],
    ["a dictionary's get", "python", "print(data.get('vars', {}).get('key'))"],
    ["an environment name made as it runs", "python", `os.environ["${env("VAR_")}" + name]`],
    ["a template literal", "node", "const k = ctx[`vars`].key;"],
    ["a jq filter", "sh", "jq -r '{vars} | .[] | .key'"],
    ["a property by its name", "powershell", "$ctx | Select-Object -ExpandProperty vars"],
    ["a search of the environment", "sh", "env | grep '_VAR_'"],
  ])("switches it off as written, and says why: %s", (_what, language, body) => {
    const b = boardWith({ key: "BRD" });
    b.custom(script(language, body));
    b.on("", "on");
    const { action, because, modes } = b.read();
    expect(action).toEqual(script(language, body));
    expect(modes).toEqual({ board: "off" });
    expect(because).toMatch(
      /its script reads them in a way the update couldn't change\. Give it inputs instead, or a `vars` of its own/,
    );
    expect(because).toMatch(/`key` was `BRD`\.$/);
    expect(b.db.prepare("SELECT off_until_edited, gone_variables_json FROM sail_custom").get()).toEqual({
      off_until_edited: 1,
      gone_variables_json: '["key"]',
    });
  });

  it("names every variable, with each project's value", () => {
    const b = boardWith({ key: "BRD", empty: "" }, { Api: { key: "API" }, Blog: {} });
    b.custom(script("node", "const v = ctx.vars;"));
    expect(b.read().because).toMatch(/`key` was `BRD` and `API` in Api\. `empty` was blank\.$/);
  });

  it("doesn't count a script's own word, in a comment, a flag or on a board with no variables", () => {
    const commented = boardWith({ key: "BRD" });
    commented.custom(script("sh", "# needs these env vars\nansible --extra-vars x=1\necho $MY_VAR_X"));
    expect(commented.read().because).toBeNull();
    const none = boardWith({});
    none.custom(script("node", "const vars = 1;"));
    expect(none.read().because).toBeNull();
  });

  it("isn't one when only what the app started the script with says so, which goes, or another name does", () => {
    const b = boardWith({});
    const lines = (...text: string[]) => text.join("\n");
    b.custom(
      script(
        "node",
        lines(
          "// The context arrives as JSON on stdin, read here into ctx: { automation, project: { id }, inputs, vars, task, pr }.",
          "// vars are the project's variables (Settings › Sail). Reading one by name means it won't run where that has no value.",
          `console.log("Variables:", ctx.vars, "Inputs:", ctx.inputs);`,
          `console.log(process.env.${env("VARIANT")});`,
        ),
      ),
    );
    b.on("", "on");
    const { action, because } = b.read();
    expect(because).toBeNull();
    expect(action.body).toBe(
      lines(
        "// The context arrives as JSON on stdin, read here into ctx: { automation, project: { id }, inputs, task, pr }.",
        `console.log("Inputs:", ctx.inputs);`,
        `console.log(process.env.${env("VARIANT")});`,
      ),
    );
  });

  it("knows the starter of a shell script too", () => {
    const b = boardWith({});
    const of = (name: string) => `$${env(name)}`;
    b.custom(
      script(
        "sh",
        `# Each variable is ${of("VAR_<NAME>")} and each input ${of("INPUT_<NAME>")}; naming a variable means it won't run where it has no value.\necho hi`,
      ),
    );
    expect(b.read()).toMatchObject({
      because: null,
      action: { body: `# Each input is ${of("INPUT_<NAME>")}.\necho hi` },
    });
  });
});

describe("a change that waits for a yes", () => {
  it("gets inputs too", () => {
    const b = boardWith({ key: "BRD" });
    b.custom(agent("Say hi"), { definition: { name: "Sync", action: agent("Say {{vars.key}}") }, note: "" });
    expect(b.read().proposal).toMatchObject({
      definition: { action: { prompt: "Say {{inputs.key}}", inputs: [input("key", "Key", "BRD")] } },
      note: "",
    });
  });

  it("can't be applied when an input can't hold what it read, wherever the automation is on", () => {
    const b = boardWith({ key: "BRD" }, { Api: { key: "API" } });
    b.custom(agent("Say hi"), { definition: { name: "Sync", action: agent("Say {{vars.key}}") }, note: "Better" });
    b.on("", "on");
    const { proposal, because, modes } = b.read();
    expect(proposal.definition.action.inputs).toEqual([input("key", "Key", "BRD")]);
    expect(proposal.note).toBe("Better");
    expect(proposal.blocked).toBe(
      "Variables are gone, and one this reads had another value, or none, in Api. An input has one value for every project: ask for a version with the right one. `key` was `BRD` and `API` in Api",
    );
    expect(because).toBeNull();
    expect(modes).toEqual({ board: "on" });
  });

  it.each([
    ["several values", { Api: { key: "ONE" }, Blog: { key: "TWO" } }, /`key` had a different value in each project/],
    ["none", { Api: {}, Blog: {} }, /`key` had no value/],
  ])("can't be applied with %s for what it reads", (_what, projects, why) => {
    const b = boardWith({}, projects);
    b.custom(agent("Say hi"), { definition: { name: "Sync", action: agent("Say {{vars.key}}") }, note: "" });
    const { blocked } = b.read().proposal;
    expect(blocked).toMatch(why);
    expect(blocked).toContain("Ask for a version with a value for its input");
  });

  it("stays as written when its script can't be changed, and can't be applied", () => {
    const b = boardWith({ key: "BRD" });
    const action = script("node", "const v = ctx.vars;");
    b.custom(agent("Say hi"), { definition: { name: "Sync", action }, note: "" });
    const { proposal, because } = b.read();
    expect(proposal.definition.action).toEqual(action);
    expect(proposal.blocked).toMatch(/its script reads them in a way .* Ask for a version that reads inputs instead\./);
    expect(because).toBeNull();
  });

  it("is the automation itself when it waits for its first yes, which says why", () => {
    const b = boardWith({}, { Api: { key: "ONE" }, Blog: { key: "TWO" } });
    b.custom(agent("Say {{vars.key}}"), { definition: null, note: "" });
    const { proposal, because } = b.read();
    expect(proposal).toEqual({ definition: null, note: "" });
    expect(because).toContain("`key` was `ONE` in Api and `TWO` in Blog.");
  });
});

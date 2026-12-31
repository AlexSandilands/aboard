import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_HARNESSES, brandEnv, COMMAND_TOOLS, COMMANDS } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { boardsServer, stopServers } from "../../server/src/test/boards.ts";
import { LOCAL_SIGN_IN } from "../../server/src/test/serverConfig.ts";
import { DISK_TEST_TIMEOUT } from "../../server/src/test/timeouts.ts";
import { removeHomes, testCli } from "./testCli.ts";

// The commands for a board's tasks, plans, epics, reviews, automations and suggestions, one after another as somebody
// would type them, against a whole Cortex.

afterEach(async () => {
  await stopServers();
  removeHomes();
});

const BOARD_GROUPS = new Set(["look", "tasks", "plans", "reviews", "automations"]);

const setup = async (agent: boolean) => {
  const s = await boardsServer({ signIn: LOCAL_SIGN_IN });
  const { services } = s.host.contexts()[0]!;
  services.projects.create({ title: "App", repository: "github.com/acme/app" });
  const t = testCli({ gitOrigin: async () => "git@github.com:acme/app.git" });
  const { token } = services.devices.add({ kind: "cli", name: "laptop" });
  Object.assign(t.cli.env, { [brandEnv("SERVER")]: s.server.url, [brandEnv("KEY")]: token });
  if (agent) t.cli.env[AGENT_HARNESSES["claude-code"].idEnvVar] = "11111111-1111-4111-8111-111111111111";
  writeFileSync(join(t.home, "plan.md"), "## Build\n\n- [ ] Write it\n- [ ] Test it\n");
  writeFileSync(
    join(t.home, "found.json"),
    JSON.stringify([{ severity: "major", title: "Wrong sum", body: "It adds twice", file: "a.ts", line: 3 }]),
  );
  writeFileSync(
    join(t.home, "auto.json"),
    JSON.stringify({
      name: "Tidy",
      trigger: { kind: "schedule", schedule: { kind: "hourly", everyHours: 24 } },
      action: { kind: "script", language: "node", body: "console.log('done')" },
    }),
  );
  return { s, services, t };
};

/** What is typed, and what it exits with: for the owner, and for an agent where that differs. */
const WALK: ReadonlyArray<readonly [words: readonly string[], exit?: number, agents?: number]> = [
  [["overview"]],
  [["projects", "list"]],
  [["projects", "add", "github.com/acme/other", "--name", "Other"]],
  [["projects", "add"]],
  [["machines", "list"]],
  [["tasks", "add", "Fix the sum", "-d", "It is off by one", "--label", "bug", "--sail", "on"]],
  [
    [
      "tasks",
      "create",
      "Ship it",
      "--file",
      "plan.md",
      "--tier",
      "light",
      "--tier-reason",
      "Small",
      "--blocked-by",
      "1",
    ],
  ],
  [["tasks", "list"]],
  [["tasks", "list", "--status", "planned", "--json"]],
  [["tasks", "show", "2"]],
  [["tasks", "edit", "1", "--priority", "--due", "2027-01-31", "--check", "never", "--project", "Other"]],
  [["tasks", "edit", "1", "--due", "none"]],
  [["plan", "set", "1", "--plan", "## Do\n- [ ] One\n- [ ] Two"]],
  [["plan", "show", "1"]],
  [["plan", "add", "1", "Three", "Four"]],
  [["plan", "edit", "1", "--steps", '[{"step":"1.2","notes":"Careful"}]']],
  [["tasks", "move", "1", "in_progress"]],
  [["step", "1", "1.1", "done"]],
  [["tasks", "note", "1", "Half way"]],
  [["tasks", "attention", "1", "Look at this"]],
  [["tasks", "attention", "1", "--clear"]],
  [["links", "add", "1", "https://github.com/acme/app/pull/7", "--label", "The change"]],
  [["links", "remove", "1", "https://github.com/acme/app/pull/7"]],
  [["epics", "create", "Checkout", "--task", "2"]],
  [["epics", "list"]],
  [["epics", "show", "3"]],
  [["review", "start", "1"], 1],
  [["review", "submit", "1", "--file", "found.json", "--summary", "One thing"], 1],
  [["review", "resolve", "1", "R1.1", "fixed", "--note", "Summed once"], 1],
  [["tasks", "prompt", "2"]],
  [["tasks", "logbook", "7d"]],
  [["tasks", "stop", "2"], 0, 3],
  [["tasks", "approve", "2"], 3],
  [["tasks", "retry", "1"], 1],
  [["tasks", "message", "1", "Hello"], 1],
  [["tasks", "start", "2"], 1],
  [["tasks", "merge", "1"], 1],
  [["tasks", "image", "1", "nothing"], 1],
  [["sessions", "show", "1"], 1],
  [["automations", "show"]],
  [["automations", "draft", "--file", "auto.json", "--project", "App"]],
  [["automations", "approve", "Tidy"], 3],
  [["suggestions", "list"]],
  [["suggestions", "show", "skill:aboard-review"]],
  [["tasks", "close", "1", "wont_do"]],
];

describe("the commands for tasks", { timeout: DISK_TEST_TIMEOUT }, () => {
  // The tools an agent has over MCP, whose names mean nothing in a terminal.
  const TOOL = new RegExp(`\\b(?:${COMMAND_TOOLS.filter((name) => name.includes("_")).join("|")})\\b`);

  it.each(["the owner", "an agent"])("do what they say, and name no tool, for %s", async (who) => {
    const { services, t } = await setup(who === "an agent");
    const run = async (...words: string[]) => {
      const done = await t.type(...words, "--no-wait");
      const typed = words.join(" ");
      // A prompt and a skill are for an agent that has the tools.
      const said = /^(?:tasks prompt|suggestions show)/.test(typed) ? "" : `${done.out}\n${done.said}`;
      expect({ typed, named: TOOL.exec(said)?.[0] }).toEqual({ typed, named: undefined });
      return done;
    };
    for (const [words, exit = 0, agents = exit] of WALK) {
      const done = await run(...words);
      expect({ words, exit: done.exit, said: done.said }).toEqual({
        words,
        exit: who === "an agent" ? agents : exit,
        said: expect.any(String),
      });
    }
    const { prompt } = JSON.parse((await run("suggestions", "show", "skill:aboard-review", "--json")).out);
    writeFileSync(join(t.home, "better.md"), `${prompt.text}\nBe brief.\n`);
    const why = ["--base", prompt.hash, "--why", "It rambles"];
    expect(await run("suggestions", "write", "skill:aboard-review", "--file", "better.md", ...why)).toMatchObject({
      exit: 0,
    });
    expect(services.suggestions.list()).toMatchObject({ open: 1 });

    const first = services.tasks.summaries({}).find((task) => task.number === 1);
    expect(first).toMatchObject({ resolution: "wont_do", priority: true, dueDate: null, labels: ["bug"] });
    expect(services.tasks.detail(first!.id).phases[0]!.steps.map((step) => [step.title, step.status])).toEqual([
      ["One", "done"],
      ["Two", "todo"],
      ["Three", "todo"],
      ["Four", "todo"],
    ]);
  });

  it("are all in that walk", () => {
    const walked = new Set(WALK.flatMap(([words]) => [words[0], words.slice(0, 2).join(" ")]));
    const missing = COMMANDS.filter((c) => c.cli && BOARD_GROUPS.has(c.group) && !walked.has(c.name));
    expect(missing.map((c) => c.name)).toEqual(["suggestions write"]);
  });
});

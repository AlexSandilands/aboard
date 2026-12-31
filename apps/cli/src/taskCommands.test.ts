import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_HARNESSES, AUTOMATION_BUNDLE_FORMAT, brandEnv, COMMAND_TOOLS, COMMANDS } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { boardsServer, stopServers } from "../../server/src/test/boards.ts";
import { LOCAL_SIGN_IN } from "../../server/src/test/serverConfig.ts";
import type { TaskLaunched } from "../../server/src/integrations/agents/taskLaunch.ts";
import { asOwner } from "../../server/src/test/signIn.ts";
import { DISK_TEST_TIMEOUT } from "../../server/src/test/timeouts.ts";
import { removeHomes, testCli } from "./testCli.ts";

// The commands for a board's tasks, plans, epics, reviews, automations, skills, Sail and settings, one after another as somebody
// would type them, against a whole Cortex.

afterEach(async () => {
  await stopServers();
  removeHomes();
});

const BOARD_GROUPS = new Set(["look", "tasks", "plans", "reviews", "automations", "sail", "settings", "insight"]);

const setup = async (agent: boolean) => {
  const s = await boardsServer({ signIn: LOCAL_SIGN_IN });
  const { services, integrations } = s.host.contexts()[0]!;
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
  writeFileSync(join(t.home, "SKILL.md"), "---\nname: look\ndescription: Looks\n---\n\nLook twice.\n");
  writeFileSync(
    join(t.home, "bundle.json"),
    JSON.stringify({
      format: AUTOMATION_BUNDLE_FORMAT,
      version: 2,
      name: "Weekly",
      trigger: { kind: "schedule", schedule: { kind: "weekly", days: [1], time: "09:00" } },
      action: { kind: "script", language: "node", body: "console.log('done')" },
    }),
  );
  writeFileSync(
    join(t.home, "checks.json"),
    JSON.stringify([{ label: "Node 24", program: "node", args: ["--version"], expect: { minVersion: "24" } }]),
  );
  return { s, services, integrations, t };
};

const engine = (services: Awaited<ReturnType<typeof setup>>["services"]) =>
  services.fleet.add({
    instanceId: randomUUID(),
    name: "engine",
    routes: [{ kind: "socket", deviceId: "device-engine" }],
  });

const OWNER = {
  agent: false,
  name: "laptop",
  requester: { kind: "board", id: null, name: null },
  deviceId: null,
} as const;

/** How one ends that isn't done: what it exits with, and what it says then. */
type Ends = readonly [exit: number, says: string];

/** What is typed, and how it ends when it isn't simply done: for the owner, and for an agent where that differs. */
const WALK: ReadonlyArray<readonly [words: readonly string[], ends?: Ends | null, agents?: Ends | null]> = [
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
  [
    ["plan", "add", "1", "Five", "--phase", "1", "--new-phase", "Later"],
    [1, "either --phase or --new-phase"],
  ],
  [
    ["tasks", "prompt"],
    [1, "--plan"],
  ],
  [["plan", "edit", "1", "--steps", '[{"step":"1.2","notes":"Careful"}]']],
  [["tasks", "move", "1", "in_progress"]],
  [["step", "1", "1.1", "done"]],
  [["tasks", "note", "1", "Half way"]],
  [["tasks", "attention", "1", "Look at this"]],
  [["tasks", "attention", "1", "--clear"]],
  [
    ["tasks", "attention", "1"],
    [1, "take the flag off with `--clear`"],
  ],
  [
    ["tasks", "attention", "1", "Look", "--clear"],
    [1, "not both"],
  ],
  [
    ["links", "add", "1"],
    [2, "needs <link>"],
  ],
  [["links", "add", "1", "https://github.com/acme/app/pull/7", "--label", "The change"]],
  [["links", "remove", "1", "https://github.com/acme/app/pull/7"]],
  [["epics", "create", "Checkout", "--task", "2"]],
  [["epics", "list"]],
  [["epics", "show", "3"]],
  [
    ["review", "start", "1"],
    [1, "Local review needs a runner"],
  ],
  [["tasks", "move", "1", "review"]],
  [["review", "start", "1"]],
  [["review", "submit", "1", "--file", "found.json", "--summary", "One thing"]],
  [["review", "resolve", "1", "R1.1", "fixed", "--note", "Summed once"]],
  [["tasks", "prompt", "2"]],
  [["tasks", "logbook", "7d"]],
  [["tasks", "stop", "2"], null, [3, "Stop the agents working on #2?"]],
  [
    ["tasks", "approve"],
    [2, "needs <task>"],
  ],
  [
    ["tasks", "approve", "2", "3"],
    [1, "#3 doesn't wait for approval. Name only the ones that do: #2"],
  ],
  [
    ["tasks", "approve", "2"],
    [3, "Approve #2?"],
  ],
  [
    ["tasks", "retry", "1"],
    [1, "no failed or skipped Sail run to retry"],
  ],
  [
    ["tasks", "start", "2"],
    [1, "approve"],
    [1, "Let agents start threads"],
  ],
  [
    ["tasks", "message", "1", "Hello"],
    [1, "`tasks start` starts one"],
    [1, "Let agents start threads"],
  ],
  [
    ["tasks", "merge", "1"],
    [1, "no open pull request linked"],
  ],
  [
    ["tasks", "image", "1", "nothing"],
    [1, "has no image nothing"],
  ],
  [
    ["sessions", "show", "1"],
    [1, "no Claude Code session is linked"],
  ],
  [["automations", "show"]],
  [["automations", "draft", "--file", "auto.json", "--project", "App"]],
  [
    ["automations", "approve", "Tidy"],
    [3, "Tidy"],
  ],
  [["suggestions", "list"]],
  [["suggestions", "show", "skill:aboard-review"]],
  [["tasks", "close", "1", "wont_do"]],
  [["automations", "list", "--project", "App"]],
  [["automations", "export", "Tidy"]],
  [
    ["automations", "import", "--file", "bundle.json", "--project", "App"],
    [3, "Weekly"],
  ],
  [
    ["automations", "delete", "Tidy"],
    [3, "Tidy"],
  ],
  [["recurring", "add", "Audit", "--project", "App", "--title", "Audit {{date}}", "--on", "monday", "--at", "09:00"]],
  [["recurring", "list"]],
  [["recurring", "edit", "Audit", "off"]],
  [["recurring", "delete", "Audit"]],
  [["projects", "set", "App", "--review-model", "tier:deep"], null, [3, "Change the project App?"]],
  [["projects", "order", "Other"], null, [3, "Put the projects in another order?"]],
  [
    ["projects", "branches", "App"],
    [1, "GitHub"],
  ],
  [["projects", "checks", "set", "App", "--file", "checks.json"], null, [3, "Change what App is checked for?"]],
  [["projects", "checks", "show", "App"]],
  [["projects", "checks", "run", "App"]],
  [
    ["projects", "delete", "Other"],
    [3, "Delete the project Other for good?"],
  ],
  [["sail", "status"]],
  [["sail", "runs"]],
  [
    ["sail", "retry", "1a2b3c4d"],
    [1, "1a2b3c4d"],
  ],
  [
    ["sail", "dismiss", "1a2b3c4d"],
    [1, "1a2b3c4d"],
  ],
  [["sail", "set", "Review PRs", "preview", "--project", "App"], null, [3, "Review PRs"]],
  [["sail", "limits", "3"], null, [3, "3"]],
  [["sail", "pause"]],
  [["sail", "resume"], null, [3, "Sail"]],
  [["settings", "list"]],
  [["settings", "get", "notifications"]],
  [["settings", "set", "auto-review", "on"], null, [3, "auto-review: off → on"]],
  // Passed on by an agent with a key of its own, which no machine's switch covers.
  [["settings", "set", "review-max-rounds", "2", "--said-yes"], null, [3, "doesn't count here"]],
  [
    ["settings", "set", "agent-t3-threads", "on", "--said-yes"],
    [3, "This one always takes a yes on the board"],
  ],
  [["models", "list", "--available"]],
  [["models", "set", "pr-review", "deep"], null, [3, "PR review: the default, Standard tier → Deep tier"]],
  [["providers", "list"]],
  [["providers", "rescan"]],
  [["github", "status"]],
  [
    ["github", "disconnect"],
    [1, "No GitHub App is connected"],
  ],
  [["t3", "status", "App"]],
  [
    ["t3", "add", "App"],
    [1, "engine"],
  ],
  [["notifications", "list", "--unread"]],
  [["notifications", "read", "--all"]],
  [["stats", "--weeks", "4", "--project", "App"]],
  [["usage"]],
  [["usage", "1"]],
  [["limits"]],
  [["labels", "list"]],
  [["labels", "colour", "bug", "0"]],
  [["label", "color", "bug", "none"]],
  [["skills", "list"]],
  [["skills", "show", "aboard-review"]],
  [
    ["skills", "add", "--file", "SKILL.md"],
    [3, "look: 6 lines, shown with the question"],
  ],
  [
    ["skills", "edit", "aboard-review", "off"],
    [3, "Switch the skill aboard-review off?"],
  ],
  [
    ["skills", "remove", "aboard-review"],
    [1, "comes with the app"],
  ],
  [
    ["skills", "sync"],
    [1, "engine"],
  ],
  [
    ["suggestions", "accept", "look"],
    [1, "No open suggestion"],
  ],
  [
    ["suggestions", "reject", "look"],
    [1, "No open suggestion"],
  ],
];

describe("the commands for tasks", { timeout: DISK_TEST_TIMEOUT }, () => {
  // The tools an agent has over MCP, whose names mean nothing in a terminal.
  const TOOL = new RegExp(`\\b(?:${COMMAND_TOOLS.filter((name) => name.includes("_")).join("|")})\\b`);

  it.each(["the owner", "an agent"])("do what they say, and name no tool, for %s", async (who) => {
    const { services, t } = await setup(who === "an agent");
    const run = async (...words: string[]) => {
      const done = await t.type(...words, "--no-wait");
      const typed = words.join(" ");
      // A prompt, a skill and a reviewer's brief are for an agent that has the tools.
      const said = /^(?:tasks prompt|suggestions show|skills show|review start)/.test(typed)
        ? ""
        : `${done.out}\n${done.said}`;
      expect({ typed, named: TOOL.exec(said)?.[0] }).toEqual({ typed, named: undefined });
      return done;
    };
    for (const [words, ends = null, agents = ends] of WALK) {
      if (words.join(" ") === "tasks move 1 review") {
        // Only a task on a machine is reviewed there.
        const { id, gate } = services.tasks.summaries({}).find((task) => task.number === 1)!;
        asOwner(() => {
          services.approvals.approveAll([{ task: id, version: gate!.version! }]);
          services.holds.place(id, engine(services).id, "user");
        });
      }
      const done = await run(...words);
      const [exit, says] = (who === "an agent" ? agents : ends) ?? [0, ""];
      expect({ words, exit: done.exit, said: `${done.out}\n${done.said}` }).toEqual({
        words,
        exit,
        said: expect.stringContaining(says),
      });
      // Only so many may wait at once.
      if (exit === 3) await run("requests", "cancel", /Request (\w+)\./.exec(done.said)![1]!);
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

  it("start a task and message its agent from the owner's terminal, which needs no leave", async () => {
    const { services, integrations, t } = await setup(false);
    // Stands in for a machine's T3 Code. That a real one is reached: start_task_thread's tests.
    const machine = engine(services);
    const thread = { environmentId: "env-engine", threadId: "thread:1" };
    vi.spyOn(integrations, "launchWhere").mockReturnValue(machine);
    vi.spyOn(integrations, "launchTask").mockImplementation(async (id): Promise<TaskLaunched> => {
      const link = services.links.add(id, { t3Thread: thread }, "user");
      const workspace = { mode: "new_worktree", baseRef: "main", startFromOrigin: true } as const;
      const modelSelection = { instanceId: "claude", model: "claude-opus-5-6", options: [] };
      return {
        via: "t3",
        launch: { link, workspace, modelSelection, runtimeMode: "full-access", suggestionUnavailable: null },
      };
    });
    const sent = vi.spyOn(integrations, "messageT3Thread").mockResolvedValue(undefined);
    const plan = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
    const projectId = services.projects.list()[0]!.id;
    asOwner(() => services.tasks.create({ projectId, title: "Ship it", plan }));

    expect(await t.type("tasks", "start", "1")).toMatchObject({ exit: 0, out: expect.stringContaining("Started #1") });
    const told = await t.type("tasks", "message", "1", "Use the old dialog");
    expect(told).toMatchObject({ exit: 0, out: expect.stringContaining("Sent to #1's thread") });
    // As typed: it is the user's own word.
    expect(sent).toHaveBeenCalledWith(expect.objectContaining({ kind: "t3_thread" }), "Use the old dialog");
  });

  it("turn a task's local review on, off, and back to what the board says", async () => {
    const { services, t } = await setup(false);
    await t.type("tasks", "add", "Ship it");
    const review = async (...flag: string[]) => {
      expect(await t.type("tasks", "edit", "1", ...flag)).toMatchObject({ exit: 0 });
      return services.tasks.summaries({})[0]!.autoReview;
    };
    expect(await review("--auto-review")).toBe(true);
    expect(await review("--auto-review=false")).toBe(false);
    expect(await review("--auto-review", "none")).toBeNull();
    await review("--auto-review");
    expect(await review("--auto-review=none")).toBeNull();
  });

  it("find a task's images and save them, one that its text doesn't show too", async () => {
    const { services, t } = await setup(false);
    await t.type("tasks", "add", "Ship it");
    const taskId = services.tasks.summaries({})[0]!.id;
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
    const add = (filename: string) => services.attachments.upload({ taskId, filename, mime: "image/png", bytes });
    services.tasks.update(taskId, { description: `![](attachment:${add("shown.png").id})` }, "user");
    add("apart.png");

    const { out } = await t.type("tasks", "show", "1");
    expect(out).toContain("`tasks image 1 <id>` saves one");
    const listed = JSON.parse((await t.type("tasks", "show", "1", "--json")).out).images as Array<{ id: string }>;
    expect(listed).toMatchObject([
      { filename: "shown.png", mime: "image/png", size: bytes.length },
      { filename: "apart.png", mime: "image/png", size: bytes.length },
    ]);
    // Neither names a file on the server.
    expect(listed.flatMap(Object.keys)).not.toContain("path");
    for (const [i, { id }] of listed.entries()) {
      expect(out).toContain(`[id: ${id}]`);
      expect((await t.type("tasks", "image", "1", id, "--output", `${i}.png`)).exit).toBe(0);
      expect(new Uint8Array(readFileSync(join(t.home, `${i}.png`)))).toEqual(bytes);
    }
  });

  it("send no login that is in a repository's URL", async () => {
    const { s, services, t } = await setup(false);
    const sent: string[] = [];
    const real = t.cli.fetch;
    t.cli.fetch = async (url, init) => {
      if (typeof init?.body === "string") sent.push(init.body);
      return real(url, init);
    };
    const url = (path: string) => `https://me:t0ken@github.com/acme/${path}.git`;
    expect((await t.type("projects", "add", url("new"))).exit).toBe(0);
    expect((await t.type("tasks", "add", "One", "--project", url("app"))).exit).toBe(0);
    expect((await t.type("tasks", "edit", "1", "--project", url("new"))).exit).toBe(0);
    expect((await t.type("automations", "draft", "--file", "auto.json", "--project", url("app"))).exit).toBe(0);
    const lost = await t.type("tasks", "add", "Two", "--project", url("gone"));
    expect(lost).toMatchObject({ exit: 1, said: expect.stringContaining("no project https://github.com/acme/gone") });
    expect(services.projects.list().map((p) => p.repository)).toContain("github.com/acme/new");
    expect(sent.length).toBeGreaterThanOrEqual(5);
    const kept = JSON.stringify(s.host.commands.history({ limit: 50 }, OWNER));
    expect(kept).toContain("https://github.com/acme/new.git");
    for (const text of [...sent, kept, lost.said]) expect(text).not.toContain("t0ken");
  });

  it("send no part of a password that is in the folder's remote, with an @ in it too", async () => {
    const { s, services, t } = await setup(false);
    t.cli.gitOrigin = async () => "https://me:pass@w0rd@github.com/acme/fresh.git";
    const sent: string[] = [];
    const real = t.cli.fetch;
    t.cli.fetch = async (url, init) => {
      if (typeof init?.body === "string") sent.push(init.body);
      return real(url, init);
    };
    expect((await t.type("projects", "add")).exit).toBe(0);
    const failed = await t.type("tasks", "add", "One", "--epic", "99");
    expect(failed.exit).toBe(1);
    expect(services.projects.list().map((p) => p.repository)).toContain("github.com/acme/fresh");
    const runs = s.host.commands.history({ limit: 50 }, OWNER);
    expect(runs.map((run) => [run.command, run.state, run.args.repository])).toEqual([
      ["tasks add", "failed", "github.com/acme/fresh"],
      ["projects add", "done", "github.com/acme/fresh"],
    ]);
    expect(sent).toHaveLength(2);
    for (const text of [...sent, JSON.stringify(runs), failed.said]) expect(text).not.toMatch(/pass|w0rd/);
  });

  it("print a plan as the Markdown they take", async () => {
    const { services, t } = await setup(false);
    writeFileSync(
      join(t.home, "plan.md"),
      "## Build\n\n- [x] Write it\n  Twice:\n\n  - so\n- [~] Test it\n\n## Ship\n\n- [ ] Tag it\n",
    );
    await t.type("tasks", "create", "Ship it", "--file", "plan.md");
    await t.type("tasks", "edit", "1", "--context", "## Why\n\n- [ ] Not a step");
    const plan = () => {
      const { planContext, phases } = services.tasks.detail(services.tasks.summaries({})[0]!.id);
      return { planContext, phases: phases.map((p) => [p.title, p.steps.map((s) => [s.title, s.status, s.notes])]) };
    };
    const before = plan();
    expect(before.phases).toHaveLength(2);
    expect(before.planContext).toContain("Not a step");
    const shown = await t.type("plan", "show", "1", "--markdown");
    writeFileSync(join(t.home, "again.md"), shown.out);
    expect((await t.type("plan", "set", "1", "--file", "again.md", "--allow-deletes")).exit).toBe(0);
    expect(plan()).toEqual(before);
  });

  it("are all in that walk", () => {
    const walked = (name: string) => WALK.some(([words]) => `${words.join(" ")} `.startsWith(`${name} `));
    const missing = COMMANDS.filter((c) => c.cli && BOARD_GROUPS.has(c.group) && !walked(c.name));
    expect(missing.map((c) => c.name)).toEqual(["suggestions write"]);
  });
});

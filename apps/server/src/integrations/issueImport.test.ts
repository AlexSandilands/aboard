import {
  type AgentHarness,
  EMPTY_TOKEN_USAGE,
  harnessCliSetting,
  type ImportAnswer,
  type TicketSystem,
} from "@repo/contracts";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TEST_JIRA } from "../test/fixtures.ts";
import { createTestHarness } from "../test/harness.ts";

import type { AgentRun } from "../fleet/runner/agentOperation.ts";
import type { ImportMachineNeed, ImportMachinePick } from "../fleet/cortex/importMachine.ts";
import { importOperations } from "../fleet/runner/importOperations.ts";
import type { ClaudeMcpListing, ImportOutcome } from "./agents/headlessImport.ts";
import { createIssueImporter, MAX_IMPORT_ATTEMPTS, RESENT_WAIT_MS, type IssueDetails } from "./issueImport.ts";
import type { RunModelUsage } from "./usage/runUsage.ts";
import { SERVER_WAIT } from "../test/timeouts.ts";

// The importer on Cortex sends each import's agent to a machine (docs/features/issue-import.md#on-a-machine). Here the
// machine is the real pair of import operations, run in-process with a fake agent, so what the agent is given and what
// the task ends up with are both checked; importOnMachine.test.ts runs them across a real connection.

const GH_URL = "https://github.com/acme/app/issues/45";
/** The tools the test system allows an import to call. */
const JIRA_TOOLS = ["mcp__jira__get_jira_issue", "mcp__jira__search_jira"];
const JIRA: TicketSystem = { ...TEST_JIRA, importTools: JIRA_TOOLS };
const ENGINE = { machineId: "machine-1", name: "engine" };

const issue: IssueDetails = {
  title: "Export crashes on empty rows",
  body: "Steps:\n1. Export an empty table",
  labels: ["bug"],
  state: "open",
};
const outcome: ImportOutcome = {
  title: "Fix export crash on empty rows",
  description: "Exporting an empty table crashes.",
  labels: ["Bug", "export"],
  costUsd: 0.01,
};

/** The ticket key an agent was asked to read, from its prompt. */
const keyOf = (job: AgentRun): string | undefined => /ticket (\S+) into a task/.exec(job.prompt)?.[1];
/** What the agent was asked to summarise: "issue 46", "milestone 7". */
const summaryOf = (job: AgentRun): string | undefined => {
  const match = /Turn the GitHub (issue|milestone) "?\S+?"?(?:#| milestone )(\d+) into/.exec(job.prompt);
  return match ? `${match[1]} ${match[2]}` : undefined;
};

/** What the test's agent answers: a task's details, or an answer as the CLI gave it (one that couldn't read it). */
type Answer = (ImportOutcome & { usage?: RunModelUsage[] }) | ImportAnswer;

const asAnswer = (answer: Answer): ImportAnswer =>
  "found" in answer
    ? answer
    : {
        found: true,
        title: answer.title,
        ...(answer.description ? { description: answer.description } : {}),
        labels: answer.labels,
        ...(answer.epic ? { isEpic: true, children: answer.epic.children, childTotal: answer.epic.total } : {}),
      };

function setup(
  opts: {
    getIssue?: () => Promise<IssueDetails>;
    /** Sub-issue URLs by the parent issue's number; none by default. */
    listSubIssues?: (ref: { number: number }) => Promise<string[]>;
    getMilestone?: () => Promise<{ title: string; description: string }>;
    /** The milestone's open issue URLs; none by default. */
    listMilestoneIssues?: () => Promise<string[]>;
    /** The machine's agent; it answers `outcome` by default. */
    runImport?: (job: AgentRun) => Promise<Answer>;
    /** The MCP servers the CLI reports as connected. */
    servers?: string[];
    listServers?: () => Promise<string[] | ClaudeMcpListing>;
    /** The MCP servers each provider's CLI lists (listUserMcpServers); unknown (null) by default. */
    installed?: Partial<Record<AgentHarness, string[] | null>>;
    /** The machine picked for each import; engine by default, with the first provider that has the servers. */
    pick?: (need: ImportMachineNeed) => { machineId: string; name: string } | (ImportMachinePick & { machineId: null });
    now?: () => number;
  } = {},
) {
  const h = createTestHarness();
  const s = h.services;
  const project = s.projects.create({ title: "Alpha", repository: "github.com/acme/alpha" });
  s.settings.update({ ticketSystems: [JIRA], providers: [{ id: "claude-code", enabled: true }] });
  const jobs: AgentRun[] = [];
  const listed: string[] = [];
  const warnings: string[] = [];
  const installedAsked: AgentHarness[] = [];
  const needs: ImportMachineNeed[] = [];
  const sent: Array<{ machineId: string; operation: string; jobId: string }> = [];
  const log = { warn: (message: string) => void warnings.push(message) };
  const operations = importOperations({
    agent: async (job) => {
      jobs.push(job);
      const answer = await (opts.runImport ? opts.runImport(job) : Promise.resolve(outcome));
      return {
        output: asAnswer(answer),
        usage: "usage" in answer ? (answer.usage ?? []) : [],
        costUsd: "costUsd" in answer ? answer.costUsd : null,
      };
    },
    cliFor: (provider) => harnessCliSetting(s.settings.get(), provider),
    listClaudeMcp: (_cli, cwd) => {
      listed.push(cwd);
      return opts.listServers ? opts.listServers() : Promise.resolve(opts.servers ?? ["jira"]);
    },
    userMcpServers: (provider) => {
      installedAsked.push(provider);
      return Promise.resolve(opts.installed?.[provider] ?? null);
    },
    log,
  });
  const importer = createIssueImporter({
    services: () => s,
    issues: {
      getIssue: opts.getIssue ?? (() => Promise.resolve(issue)),
      listSubIssues: opts.listSubIssues ?? (() => Promise.resolve([])),
      getMilestone:
        opts.getMilestone ?? (() => Promise.resolve({ title: "Checkout v2", description: "The new checkout." })),
      listMilestoneIssues: opts.listMilestoneIssues ?? (() => Promise.resolve([])),
    },
    machines: {
      pick: (need) => {
        needs.push(need);
        const picked = opts.pick ? opts.pick(need) : ENGINE;
        const has = (provider: AgentHarness) => need.servers.every((n) => opts.installed?.[provider]?.includes(n));
        return picked.machineId === null
          ? picked
          : { ...picked, provider: need.providers.find(has) ?? need.providers[0]! };
      },
      async run(machineId, spec, args, jobId) {
        sent.push({ machineId, operation: spec.id, jobId });
        const operation = operations.find((o) => o.spec.id === spec.id)!;
        const result = await operation.run({
          args: spec.args.parse(args),
          cwd: tmpdir(),
          signal: new AbortController().signal,
          update: () => {},
          exec: () => Promise.reject(new Error("No program runs here")),
        });
        // As it comes back over the connection.
        return JSON.parse(JSON.stringify(result)) as unknown;
      },
    },
    log,
    ...(opts.now ? { now: opts.now } : {}),
  });
  const create = (sourceUrl: string) => s.tasks.create({ projectId: project.id, sourceUrl });
  const run = async (taskId: string) => {
    importer.start(taskId);
    await importer.idle();
    return s.tasks.detail(taskId);
  };
  return { h, s, project, importer, jobs, listed, warnings, installedAsked, needs, sent, create, run };
}

describe("issue import", () => {
  it("records each import run's tokens and reported cost on its task, for a GitHub issue and a ticket", async () => {
    const usage = [{ model: "claude-haiku-5-5", tokens: { ...EMPTY_TOKEN_USAGE, input: 1_000, output: 200 } }];
    const { s, create, run } = setup({ runImport: () => Promise.resolve({ ...outcome, usage }) });
    for (const url of [GH_URL, "PROJ-7"]) {
      const task = await run(create(url).id);
      const rows = s.usage.taskUsage(task.id)?.rows ?? [];
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ kind: "run", purpose: "import", costUsd: 0.01, costSource: "reported" });
      expect(rows[0]!.tokens).toMatchObject({ input: 1_000, output: 200 });
    }
  });

  it("summarises a GitHub issue into the task and records its state on the link", async () => {
    const { s, create, run, jobs } = setup();
    s.tasks.create({ projectId: s.projects.list()[0]!.id, title: "Other", labels: ["ux"] });
    const done = await run(create(GH_URL).id);
    expect(done).toMatchObject({
      title: "Fix export crash on empty rows",
      description: "Exporting an empty table crashes.",
      labels: ["bug", "export"],
      import: { status: "done", error: null },
    });
    expect(done.links[0]).toMatchObject({ kind: "issue", snapshot: { state: "open", title: issue.title } });
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      // The light tier, which has no model set here: the CLI's default.
      model: null,
      cwd: tmpdir(),
      shape: "githubImport",
    });
    expect(summaryOf(jobs[0]!)).toBe("issue 45");
    expect(jobs[0]!.prompt).toContain(`Title: ${issue.title}`);
    expect(jobs[0]!.prompt).toContain(
      "Labels already on the board (reuse these when they fit, add a new one only when none does): ux.",
    );
    // Summarised on a machine, under the task's own job id.
    expect(done.import).not.toHaveProperty("machine");
  });

  it("runs a tier's Claude Code model, and the CLI's default while the tier has none", async () => {
    const { s, create, run, jobs } = setup();
    const tier = (cli?: Record<string, string>) => ({ description: null, t3: null, ...(cli ? { cli } : {}) });
    s.settings.update({
      operationModels: { issueImport: { tier: "light" } },
      modelTiers: {
        light: {
          ...tier({ "claude-code": "sonnet", "copilot-cli": "gpt-5-mini" }),
          cliEffort: { "claude-code": "medium" },
        },
        standard: tier({ "copilot-cli": "x" }),
      },
    });
    await run(create(GH_URL).id);
    expect(jobs.at(-1)?.model).toBe("sonnet");
    expect(jobs.at(-1)?.effort).toBe("medium");

    s.settings.update({ operationModels: { issueImport: { tier: "standard" } } });
    await run(create("https://github.com/acme/app/issues/46").id);
    expect(jobs.at(-1)?.model).toBeNull();
    expect(jobs.at(-1)?.effort).toBeNull();
  });

  it("falls back to the issue as written when the model can't run", async () => {
    const { create, run, warnings } = setup({ runImport: () => Promise.reject(new Error("claude not found")) });
    const done = await run(create(GH_URL).id);
    expect(done).toMatchObject({
      title: issue.title,
      description: issue.body,
      labels: ["bug"],
      import: { status: "done" },
    });
    expect(warnings.join()).toContain("claude not found");
  });

  it("uses the issue as written, without running the model, when import is turned off", async () => {
    const { s, create, run, jobs } = setup();
    s.settings.update({ issueImportEnabled: false });
    const done = await run(create(GH_URL).id);
    expect(done).toMatchObject({ title: issue.title, import: { status: "done" } });
    expect(jobs).toEqual([]);
  });

  it("fails with the reason when the issue can't be read", async () => {
    const { s, create, run } = setup({ getIssue: () => Promise.reject(new Error("gh is not signed in")) });
    const failed = await run(create(GH_URL).id);
    expect(failed).toMatchObject({ title: "acme/app#45", import: { status: "failed", error: "gh is not signed in" } });
    expect(failed.events.map((e) => e.type)).toContain("import_failed");
    expect(s.imports.pending()).toEqual([]);
  });

  it("reads a ticket with its system's tools and instructions", async () => {
    const { create, run, jobs, listed, needs, sent } = setup({
      servers: ["jira", "slack"],
      runImport: () => Promise.resolve({ ...outcome, labels: ["Jira"] }),
    });
    const task = create("PROJ-7");
    const done = await run(task.id);
    expect(done).toMatchObject({ title: outcome.title, labels: ["jira"], import: { status: "done" } });
    // Any machine, one whose CLI has the server the tools name first.
    expect(needs).toEqual([{ machineId: null, providers: ["claude-code"], servers: ["jira"] }]);
    expect(sent).toEqual([{ machineId: ENGINE.machineId, operation: "import.ticket", jobId: `import-${task.id}` }]);
    expect(keyOf(jobs[0]!)).toBe("PROJ-7");
    expect(jobs[0]!.prompt).toContain(`System: Jira\nInstructions:\n${TEST_JIRA.importInstructions}`);
    expect(jobs[0]).toMatchObject({
      shape: "ticketImport",
      // Only what the system lists: the board doesn't guess tool names.
      tools: JIRA_TOOLS,
    });
    // Not the project's folder: its .mcp.json and settings are the repo's, and the run doesn't load them.
    expect(jobs[0]!.cwd).toBe(tmpdir());
    expect(listed).toEqual([tmpdir()]);
    // Every server's write-looking tools are denied, whatever the user's settings allow.
    expect(jobs[0]!.deniedTools).toEqual(expect.arrayContaining(["mcp__jira__create*", "mcp__slack__post*"]));
  });

  it("reads a ticket of another system with that system's own tools", async () => {
    const { s, create, run, jobs } = setup({ servers: ["jira", "shop"] });
    const shop: TicketSystem = {
      id: "shop",
      name: "Shop tracker",
      keyPattern: String.raw`SHOP-\d+`,
      autoLink: false,
      importTools: ["mcp__shop__read_ticket"],
      importInstructions: "Fetch it with read_ticket.",
    };
    s.settings.update({ ticketSystems: [shop, JIRA] });
    await run(create("SHOP-3").id);
    await run(create("PROJ-7").id);
    expect(keyOf(jobs[0]!)).toBe("SHOP-3");
    expect(jobs[0]!.prompt).toContain(`System: Shop tracker\nInstructions:\n${shop.importInstructions}`);
    expect(jobs[0]).toMatchObject({ tools: ["mcp__shop__read_ticket"] });
    expect(keyOf(jobs[1]!)).toBe("PROJ-7");
    expect(jobs[1]!.prompt).toContain("System: Jira");
    expect(jobs[1]).toMatchObject({ tools: JIRA_TOOLS });
  });

  it("fails a ticket import, and keeps a GitHub issue as written, when no provider can run it", async () => {
    const { s, create, run, jobs, warnings } = setup();
    // Every offered provider runs both now, so only switching them all off leaves none.
    s.settings.update({ providers: [{ id: "claude-code", enabled: false }] });
    const ticket = await run(create("PROJ-9").id);
    expect(ticket.import).toMatchObject({
      status: "failed",
      error: expect.stringContaining("Issue import needs a provider that can return structured output"),
    });
    const issueTask = await run(create(GH_URL).id);
    expect(issueTask).toMatchObject({ title: issue.title, import: { status: "done" } });
    expect(jobs).toHaveLength(0);
    expect(warnings.some((w) => w.includes("Settings → Providers"))).toBe(true);
  });

  it("summarises a GitHub issue on a Codex model typed for it, and reads a ticket there too", async () => {
    const { s, create, run, jobs, warnings } = setup({ installed: { codex: ["jira", "github"] } });
    s.settings.update({
      providers: [{ id: "codex", enabled: true, cliPath: "/opt/codex" }],
      operationModels: { issueImport: { provider: "codex", model: "gpt-mini" } },
    });
    const done = await run(create(GH_URL).id);
    expect(done).toMatchObject({ title: outcome.title, import: { status: "done" } });
    expect(jobs[0]).toMatchObject({ provider: "codex", cli: "/opt/codex", model: "gpt-mini" });
    expect(warnings.some((w) => w.includes("Codex can't confine its file reads"))).toBe(true);
    // Codex is the only provider on, so it runs the user's own MCP servers: the ticket reads there, with its list.
    const ticket = await run(create("PROJ-9").id);
    expect(ticket.import).toMatchObject({ status: "done" });
    expect(jobs[1]).toMatchObject({ provider: "codex", otherMcpServers: ["jira", "github"] });
    expect(jobs[1]!.deniedTools).toContain("mcp__github__create*");
  });

  it("reads a ticket on a provider that has its server, or the ticket system's own choice", async () => {
    const { s, create, run, jobs, needs, warnings } = setup({
      installed: { codex: ["jira"], "claude-code": ["jira"] },
    });
    s.settings.update({
      providers: [
        { id: "claude-code", enabled: true },
        { id: "codex", enabled: true },
      ],
    });
    expect((await run(create("PROJ-1").id)).import).toMatchObject({ status: "done" });
    // Either may read it, in the Providers page's order; which one has the server is the machine's to say.
    expect(needs[0]).toMatchObject({ providers: ["claude-code", "codex"], servers: ["jira"] });
    expect(jobs[0]).toMatchObject({ provider: "claude-code" });
    // The system's own choice wins; a built-in tool's rule is Claude Code's, and the log says Codex goes without it.
    s.settings.update({ ticketSystems: [{ ...JIRA, importTools: [...JIRA_TOOLS, "WebFetch"], mcpProvider: "codex" }] });
    expect((await run(create("PROJ-2").id)).import).toMatchObject({ status: "done" });
    expect(needs[1]).toMatchObject({ providers: ["codex"] });
    expect(jobs[1]).toMatchObject({ provider: "codex", otherMcpServers: ["jira"] });
    expect(warnings.join("\n")).toContain("WebFetch is a Claude Code tool, so Codex reads the ticket without it.");
  });

  it("refuses a ticket whose server isn't installed in the provider picked for it, and never runs elsewhere", async () => {
    const { s, create, run, jobs } = setup({
      installed: { codex: ["github"], "claude-code": ["jira"] },
    });
    s.settings.update({
      providers: [
        { id: "claude-code", enabled: true },
        { id: "codex", enabled: true },
      ],
      ticketSystems: [{ ...JIRA, mcpProvider: "codex" }],
    });
    const done = await run(create("PROJ-3").id);
    expect(done.import).toMatchObject({
      status: "failed",
      error: expect.stringContaining('The MCP server "jira" isn\'t installed in Codex.'),
    });
    expect(jobs).toHaveLength(0);
    // With none picked, the one that has the server reads it.
    s.settings.update({ ticketSystems: [JIRA] });
    expect((await run(create("PROJ-4").id)).import).toMatchObject({ status: "done" });
    expect(jobs[0]).toMatchObject({ provider: "claude-code" });
  });

  it("on Claude Code, reads one `claude mcp list` for both the deny rules and the not-installed check", async () => {
    const { create, run, jobs, listed, installedAsked } = setup({ servers: ["github"] });
    const done = await run(create("PROJ-7").id);
    expect(done.import).toMatchObject({
      status: "failed",
      error: expect.stringContaining('The MCP server "jira" isn\'t installed in Claude Code.'),
    });
    expect(jobs).toHaveLength(0);
    expect(listed).toHaveLength(1);
    expect(installedAsked).not.toContain("claude-code");
  });

  it("on Claude Code, matches a server listed by its display name (claude.ai Atlassian) to the rule's key", async () => {
    const { s, create, run, jobs } = setup({
      listServers: () => Promise.resolve({ all: ["claude.ai Atlassian"], connected: ["claude.ai Atlassian"] }),
    });
    s.settings.update({ ticketSystems: [{ ...JIRA, importTools: ["mcp__claude_ai_Atlassian__getJiraIssue"] }] });
    expect((await run(create("PROJ-9").id)).import).toMatchObject({ status: "done" });
    expect(jobs).toHaveLength(1);
  });

  // The importer refuses nothing; Codex's driver then refuses a read-only run with no list (headlessImport.test.ts).
  it("passes no server list to the run when the provider's list couldn't be read", async () => {
    const { s, create, run, jobs } = setup({ installed: { codex: null } });
    s.settings.update({ providers: [{ id: "codex", enabled: true }] });
    expect((await run(create("PROJ-8").id)).import).toMatchObject({ status: "done" });
    expect(jobs[0]).toMatchObject({ provider: "codex" });
    expect(jobs[0]).not.toHaveProperty("otherMcpServers");
  });

  it("asks which servers are connected once for several imports", async () => {
    const { create, run, listed } = setup();
    await run(create("PROJ-7").id);
    await run(create("PROJ-8").id);
    expect(listed).toHaveLength(1);
  });

  it("shares one listing of MCP servers between imports that start together", async () => {
    let release: (servers: string[]) => void = () => {};
    const { s, create, importer, listed } = setup({
      listServers: () => new Promise<string[]>((resolve) => (release = resolve)),
    });
    importer.start(create("PROJ-7").id);
    importer.start(create("PROJ-8").id);
    await Promise.resolve();
    release(["jira"]);
    await importer.idle();
    expect(listed).toHaveLength(1);
    expect(s.imports.pending()).toEqual([]);
  });

  it("still runs when the MCP servers couldn't be listed, denying writes on the system's own server", async () => {
    const { create, run, warnings, jobs } = setup({
      listServers: () => Promise.reject(new Error("claude not found")),
    });
    const done = await run(create("PROJ-7").id);
    expect(done.import).toMatchObject({ status: "done" });
    expect(warnings.join()).toContain("claude not found");
    expect(jobs[0]!.deniedTools).toContain("mcp__jira__create*");
  });

  it("asks again after a listing that came back empty", async () => {
    const { create, run, listed } = setup({ servers: [] });
    await run(create("PROJ-7").id);
    await run(create("PROJ-8").id);
    expect(listed).toHaveLength(2);
  });

  it("covers the servers its tools name in the deny rules even when the CLI didn't list them", async () => {
    // Listed but not connected (its health check failed): it is installed, so the run goes ahead with it denied writes.
    const { s, create, run, jobs } = setup({
      listServers: () => Promise.resolve({ all: ["other", "corp"], connected: ["other"] }),
    });
    s.settings.update({ ticketSystems: [{ ...TEST_JIRA, importTools: ["mcp__corp__read_ticket"] }] });
    await run(create("PROJ-7").id);
    expect(jobs[0]!.tools).toEqual(["mcp__corp__read_ticket"]);
    expect(jobs[0]!.deniedTools).toEqual(expect.arrayContaining(["mcp__corp__create*", "mcp__other__create*"]));
  });

  it("fails a ticket import whose system has no import tools, saying where to add them", async () => {
    const none = setup();
    none.s.settings.update({ ticketSystems: [{ ...TEST_JIRA, importTools: [] }] });
    const noTool = await none.run(none.create("PROJ-7").id);
    expect(noTool.import).toMatchObject({
      status: "failed",
      error: "Add the tools it may use to Jira in Settings → Source control & issues",
    });
    expect(none.jobs).toEqual([]);
    expect(none.listed).toEqual([]);
  });

  it("fails a ticket import when import is turned off, saying so", async () => {
    const off = setup();
    off.s.settings.update({ issueImportEnabled: false });
    const disabled = await off.run(off.create("PROJ-7").id);
    expect(disabled.import?.error).toContain("turned off");
  });

  it("fails a ticket import the model can't read, with its reason", async () => {
    const { create, run } = setup({ runImport: () => Promise.resolve({ found: false, reason: "PROJ-7 not found" }) });
    expect((await run(create("PROJ-7").id)).import).toMatchObject({ status: "failed", error: "PROJ-7 not found" });
    // One that fails on the machine says which.
    const broken = setup({ runImport: () => Promise.reject(new Error("Claude Code's import failed: timed out")) });
    expect((await broken.run(broken.create("PROJ-7").id)).import).toMatchObject({
      status: "failed",
      error: "engine: Claude Code's import failed: timed out",
    });
  });

  it("picks up pending imports after a restart, and gives up after a few tries", async () => {
    const { s, create, importer, jobs } = setup();
    const resumed = create(GH_URL);
    const stuck = create("https://github.com/acme/app/issues/46");
    for (let i = 0; i < MAX_IMPORT_ATTEMPTS; i++) s.imports.claim(stuck.id);
    importer.resume();
    await importer.idle();
    expect(s.tasks.summary(resumed.id).import?.status).toBe("done");
    expect(s.tasks.summary(stuck.id).import).toMatchObject({ status: "failed" });
    expect(s.tasks.summary(stuck.id).import?.error).toContain("Gave up");
    expect(jobs).toHaveLength(1);
  });

  it("runs a retried import again", async () => {
    let fail = true;
    const { s, create, run } = setup({
      getIssue: () => (fail ? Promise.reject(new Error("offline")) : Promise.resolve(issue)),
    });
    const id = create(GH_URL).id;
    expect((await run(id)).import?.status).toBe("failed");
    fail = false;
    s.imports.retry(id, "user");
    expect(await run(id)).toMatchObject({ title: outcome.title, import: { status: "done" } });
  });

  it("lets an import finish for a task deleted or archived while it ran", async () => {
    const gate: { release: () => void } = { release: () => {} };
    const slow = () =>
      new Promise<IssueDetails>((resolve) => {
        gate.release = () => resolve(issue);
      });
    const deleted = setup({ getIssue: slow });
    const gone = deleted.create(GH_URL);
    deleted.importer.start(gone.id);
    deleted.s.tasks.update(gone.id, { archived: true }, "user");
    deleted.s.tasks.delete([gone.id], {}, "user");
    deleted.s.tasks.purge([gone.id], "user");
    gate.release();
    await deleted.importer.idle();
    expect(deleted.s.imports.get(gone.id)).toBeNull();

    const archived = setup({ getIssue: slow });
    const task = archived.create(GH_URL);
    archived.importer.start(task.id);
    archived.s.tasks.update(task.id, { archived: true }, "user");
    gate.release();
    await archived.importer.idle();
    expect(archived.s.tasks.summary(task.id).import?.status).toBe("done");
  });

  it("waits for a machine that can read a ticket, with the reason, and runs once one can", async () => {
    let free = false;
    const { s, create, importer, run, jobs } = setup({
      pick: () => (free ? ENGINE : { machineId: null, reason: "engine is offline", waits: true }),
    });
    const task = create("PROJ-7");
    const waiting = await run(task.id);
    expect(waiting.import).toMatchObject({
      status: "pending",
      machine: null,
      waiting: "No machine can read it now: engine is offline.",
    });
    // Nothing ran, so no attempt counts.
    expect(s.imports.get(task.id)?.attempts).toBe(0);
    expect(jobs).toEqual([]);

    // Asked again while nothing changed: it keeps waiting, and logs no change.
    const updatedAt = s.imports.get(task.id)?.updatedAt;
    importer.retryWaiting();
    await importer.idle();
    expect(s.imports.get(task.id)?.updatedAt).toBe(updatedAt);

    free = true;
    importer.retryWaiting();
    await importer.idle();
    expect(s.tasks.detail(task.id)).toMatchObject({ title: outcome.title, import: { status: "done" } });
    expect(s.imports.get(task.id)).toMatchObject({ attempts: 1, machineName: null, waiting: null });
  });

  it("after a restart, waits a while for the machine a ticket was sent to, which may still be reading it", async () => {
    let at = Date.parse("2026-12-01T10:00:00.000Z");
    let back = false;
    const { s, create, importer, needs, sent } = setup({
      now: () => at,
      pick: (need) =>
        need.previous?.waitFor && !back
          ? { machineId: null, reason: "it was sent to engine before the board restarted", waits: true }
          : ENGINE,
    });
    const task = create("PROJ-7");
    // As the board left it when it stopped: claimed and sent, still pending.
    s.imports.claim(task.id);
    s.imports.sentTo(task.id, ENGINE);

    importer.resume();
    await importer.idle();
    expect(needs.at(-1)).toMatchObject({ previous: { machineId: ENGINE.machineId, waitFor: true } });
    expect(s.imports.get(task.id)).toMatchObject({ status: "pending", machineId: ENGINE.machineId, machineName: null });
    expect(s.tasks.summary(task.id).import?.waiting).toContain("sent to engine before the board restarted");
    expect(sent).toEqual([]);

    // It comes back: the import goes to it, under the same job id, so the job still running there is joined.
    back = true;
    importer.retryWaiting();
    await importer.idle();
    expect(sent).toEqual([{ machineId: ENGINE.machineId, operation: "import.ticket", jobId: `import-${task.id}` }]);
    expect(s.imports.get(task.id)).toMatchObject({ status: "done", machineId: null });

    // Long after the restart, any machine may take one that waits.
    back = false;
    const later = create("PROJ-8");
    s.imports.claim(later.id);
    s.imports.sentTo(later.id, ENGINE);
    at += RESENT_WAIT_MS;
    importer.resume();
    await importer.idle();
    expect(needs.at(-1)).toMatchObject({ previous: { machineId: ENGINE.machineId, waitFor: false } });
    expect(s.imports.get(later.id)?.status).toBe("done");
  });

  describe("the recheck once a restart is no longer recent", () => {
    /** A ticket sent to engine before the restart, which waits for engine while the restart is recent. */
    async function waiting() {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const clock = { at: Date.parse("2026-12-01T10:00:00.000Z") };
      const got = setup({
        now: () => clock.at,
        pick: (need) =>
          need.previous?.waitFor
            ? { machineId: null, reason: "it was sent to engine before the board restarted", waits: true }
            : { machineId: "machine-2", name: "spare" },
      });
      const task = got.create("PROJ-7");
      got.s.imports.claim(task.id);
      got.s.imports.sentTo(task.id, ENGINE);
      got.importer.resume();
      await got.importer.idle();
      expect(got.s.imports.get(task.id)?.waiting).toContain("sent to engine before the board restarted");
      return { ...got, task, clock };
    }
    afterEach(() => vi.useRealTimers());

    it("sends a waiting import to any machine once the wait is over, though no machine connects to say so", async () => {
      const { s, importer, task, clock, sent } = await waiting();
      clock.at += RESENT_WAIT_MS;
      vi.advanceTimersByTime(RESENT_WAIT_MS);
      await importer.idle();
      expect(sent).toEqual([{ machineId: "machine-2", operation: "import.ticket", jobId: `import-${task.id}` }]);
      expect(s.imports.get(task.id)?.status).toBe("done");
    });

    it("never fires once the board's integrations stop, as its database may be closed by then", async () => {
      const { s, importer, task, clock, sent } = await waiting();
      const pending = vi.spyOn(s.imports, "pending");
      const fired = vi.spyOn(importer, "retryWaiting");
      importer.stop();
      clock.at += RESENT_WAIT_MS;
      vi.advanceTimersByTime(RESENT_WAIT_MS);
      // A stopped importer ignores a recheck, so a timer left running would only show here.
      expect(fired).not.toHaveBeenCalled();
      importer.retryWaiting();
      importer.start(task.id);
      await importer.idle();
      expect(pending).not.toHaveBeenCalled();
      expect(sent).toEqual([]);
    });

    it("logs, rather than throws, when the board can't be read as it fires", async () => {
      const { s, importer, clock, warnings } = await waiting();
      vi.spyOn(s.imports, "pending").mockImplementation(() => {
        throw new Error("database is not open");
      });
      clock.at += RESENT_WAIT_MS;
      expect(() => vi.advanceTimersByTime(RESENT_WAIT_MS)).not.toThrow();
      await importer.idle();
      expect(warnings.at(-1)).toContain("database is not open");
    });
  });

  it("says which machine reads it while it runs", async () => {
    const gate: { release: () => void } = { release: () => {} };
    const { s, create, importer, jobs } = setup({
      runImport: () => new Promise((resolve) => (gate.release = () => resolve(outcome))),
    });
    const task = create("PROJ-7");
    importer.start(task.id);
    await vi.waitFor(() => expect(jobs).toHaveLength(1), SERVER_WAIT);
    await vi.waitFor(
      () => expect(s.tasks.summary(task.id).import).toMatchObject({ machine: "engine", waiting: null }),
      SERVER_WAIT,
    );
    gate.release();
    await importer.idle();
    expect(s.tasks.summary(task.id).import?.status).toBe("done");
  });

  it("reads a ticket on the machine its system names, and fails it once that machine is gone", async () => {
    const { s, create, run, needs } = setup({
      pick: (need) =>
        need.machineId === "gone"
          ? {
              machineId: null,
              reason: "the machine chosen to import its tickets isn't one of your machines any more",
              waits: false,
            }
          : ENGINE,
    });
    s.settings.update({ ticketSystems: [{ ...JIRA, importMachine: "machine-1" }] });
    expect((await run(create("PROJ-7").id)).import?.status).toBe("done");
    expect(needs[0]).toMatchObject({ machineId: "machine-1" });
    s.settings.update({ ticketSystems: [{ ...JIRA, importMachine: "gone" }] });
    expect((await run(create("PROJ-8").id)).import).toMatchObject({
      status: "failed",
      error:
        "The machine chosen to import its tickets isn't one of your machines any more: pick another in Settings → Source control & issues",
    });
  });

  it("keeps a GitHub issue as written when no machine can summarise it", async () => {
    const { create, run, jobs, warnings, needs } = setup({
      pick: () => ({ machineId: null, reason: "no machine works for this board yet", waits: true }),
    });
    const done = await run(create(GH_URL).id);
    expect(done).toMatchObject({ title: issue.title, import: { status: "done" } });
    expect(needs).toEqual([{ machineId: null, providers: ["claude-code"], servers: [] }]);
    expect(jobs).toEqual([]);
    expect(warnings.join()).toContain(
      "not summarised, using the issue as written: no machine works for this board yet",
    );
  });

  it("does nothing for a task that has no pending import", async () => {
    const { s, project, importer, jobs } = setup();
    const plain = s.tasks.create({ projectId: project.id, title: "Plain" });
    importer.start(plain.id);
    await importer.idle();
    expect(jobs).toEqual([]);
  });
});

describe("importing an epic", () => {
  const ticketEpic =
    (children: string[], total = children.length) =>
    (job: AgentRun) =>
      Promise.resolve(
        keyOf(job) === "PROJ-7"
          ? { ...outcome, title: "One-page checkout", epic: { children, total } }
          : { ...outcome, title: `Do ${keyOf(job) ?? "it"}` },
      );
  const sorted = (values: Array<string | undefined>) => values.map(String).sort((a, b) => a.localeCompare(b));
  const notes = (task: { events: Array<{ type: string; payload: Record<string, unknown> }> }) =>
    task.events.filter((e) => e.type === "note").map((e) => String(e.payload.text));

  it("turns a Jira epic into an epic whose children each import on their own", async () => {
    const { s, create, run, jobs } = setup({
      runImport: ticketEpic(["PROJ-8", "PROJ-9", "not a key", "PROJ-8", "https://github.com/acme/app/issues/99"]),
    });
    const epic = await run(create("PROJ-7").id);
    expect(epic).toMatchObject({ kind: "epic", title: "One-page checkout", status: "backlog" });
    expect(epic.links[0]).toMatchObject({ kind: "ticket", ref: { system: "jira", key: "PROJ-7" } });
    expect(epic.events.map((e) => e.type)).toContain("became_epic");
    expect(sorted(epic.children.map((c) => c.title))).toEqual(["Do PROJ-8", "Do PROJ-9"]);
    expect(epic.children.every((c) => c.import?.status === "done" && c.parent?.id === epic.id)).toBe(true);
    // The epic first; its children import side by side, so in either order.
    expect(keyOf(jobs[0]!)).toBe("PROJ-7");
    expect(sorted(jobs.slice(1).map(keyOf))).toEqual(["PROJ-8", "PROJ-9"]);
    // A GitHub URL in a Jira epic's list came from the model, not Jira, so it is dropped like a bad key.
    expect(notes(epic)).toEqual(["Skipped 2 child issues that weren't a ticket of its system."]);
    expect(s.tasks.summaries({ projectId: epic.projectId })).toHaveLength(3);
  });

  it("drops a child that is a ticket of another system, which the model may have listed by mistake", async () => {
    const linear: TicketSystem = {
      ...JIRA,
      id: "linear",
      name: "Linear",
      keyPattern: undefined,
      urlPattern: String.raw`^https://linear\.app/[^/]+/issue/([A-Z][A-Z0-9]+-\d+)`,
    };
    const { s, create, run, jobs } = setup({
      runImport: ticketEpic(["PROJ-8", "https://linear.app/acme/issue/ENG-4"]),
    });
    s.settings.update({ ticketSystems: [JIRA, linear] });
    const epic = await run(create("PROJ-7").id);
    expect(epic.children.map((c) => c.title)).toEqual(["Do PROJ-8"]);
    expect(notes(epic)).toEqual(["Skipped a child issue that wasn't a ticket of its system."]);
    expect(jobs.map(keyOf)).toEqual(["PROJ-7", "PROJ-8"]);
  });

  it("reads an epic's bare-key children as its own system's, though another system listed first matches them", async () => {
    // Two systems whose keys look alike: a bare key goes to the first listed, unless the epic's system is known.
    const first: TicketSystem = { ...JIRA, id: "first", name: "First tracker", autoLink: true };
    const second: TicketSystem = {
      ...JIRA,
      id: "second",
      name: "Second tracker",
      urlPattern: String.raw`^https://second\.example\.com/issue/([A-Z][A-Z0-9_]+-\d+)`,
    };
    const { s, create, run, jobs } = setup({
      runImport: (job) =>
        Promise.resolve(keyOf(job) === "BB-7" ? { ...outcome, epic: { children: ["BB-8"], total: 1 } } : outcome),
    });
    s.settings.update({ ticketSystems: [first, second] });
    const epic = await run(create("https://second.example.com/issue/BB-7").id);
    expect(epic.kind).toBe("epic");
    expect(epic.children).toHaveLength(1);
    const child = s.tasks.detail(epic.children[0]!.id);
    // One link, under the epic's system, though the first system listed matches the key too and auto-links it.
    expect(child.links.map((l) => (l.kind === "ticket" ? l.ref : null))).toEqual([{ system: "second", key: "BB-8" }]);
    expect(child.import?.status).toBe("done");
    expect(keyOf(jobs.at(-1)!)).toBe("BB-8");
    expect(jobs.at(-1)!.prompt).toContain("System: Second tracker");
  });

  it("turns a GitHub issue with sub-issues into an epic", async () => {
    const subIssues: Record<number, string[]> = {
      45: ["https://github.com/acme/app/issues/46", "https://github.com/acme/lib/issues/2"],
      // A sub-issue with its own: epics don't nest, so it isn't even asked.
      46: ["https://github.com/acme/app/issues/47"],
    };
    const asked: number[] = [];
    const { create, run } = setup({
      listSubIssues: (ref) => {
        asked.push(ref.number);
        return Promise.resolve(subIssues[ref.number] ?? []);
      },
    });
    const epic = await run(create(GH_URL).id);
    expect(asked).toEqual([45]);
    expect(epic.children.every((c) => c.kind === "task")).toBe(true);
    expect(epic).toMatchObject({ kind: "epic", title: outcome.title });
    expect(sorted(epic.children.map((c) => c.links[0]?.url))).toEqual([
      "https://github.com/acme/app/issues/46",
      "https://github.com/acme/lib/issues/2",
    ]);
    expect(epic.children.every((c) => c.import?.status === "done")).toBe(true);
    expect(notes(epic)).toEqual([]);
  });

  it("leaves an issue without children a task, also when its sub-issues can't be read", async () => {
    const plain = setup();
    expect(await plain.run(plain.create(GH_URL).id)).toMatchObject({ kind: "task", children: [] });
    const broken = setup({ listSubIssues: () => Promise.reject(new Error("HTTP 404")) });
    expect(await broken.run(broken.create(GH_URL).id)).toMatchObject({ kind: "task", import: { status: "done" } });
    expect(broken.warnings.join()).toContain("HTTP 404");
  });

  it("puts children already on the board in the epic instead of creating them again", async () => {
    const { s, project, create, run } = setup({
      runImport: ticketEpic(["PROJ-8", "PROJ-9", "PROJ-10", "PROJ-11"]),
    });
    const loose = s.tasks.create({ projectId: project.id, title: "Loose", links: [{ value: "PROJ-8" }] });
    const other = s.tasks.createEpic({ projectId: project.id, title: "Other epic" }, [], "user");
    const taken = s.tasks.create({
      projectId: project.id,
      title: "Taken",
      epicId: other.id,
      links: [{ value: "PROJ-9" }],
    });
    const archived = s.tasks.create({ projectId: project.id, title: "Old", links: [{ value: "PROJ-10" }] });
    s.tasks.update(archived.id, { archived: true }, "user");
    const elsewhere = s.projects.create({ title: "Beta", repository: "github.com/acme/beta" });
    s.tasks.create({ projectId: elsewhere.id, title: "Beta's", links: [{ value: "PROJ-11" }] });

    const epic = await run(create("PROJ-7").id);
    const children = new Map(epic.children.map((c) => [c.id, c]));
    expect(children.has(loose.id)).toBe(true);
    expect(s.tasks.summary(loose.id).title).toBe("Loose");
    expect(children.has(taken.id)).toBe(false);
    expect(s.tasks.summary(taken.id).parent?.id).toBe(other.id);
    expect(children.has(archived.id)).toBe(false);
    // PROJ-10 (only archived) and PROJ-11 (only in another project) are new tasks.
    expect(epic.children).toHaveLength(3);
    expect(notes(epic)).toEqual([
      `Already on the board, so moved into this epic: #${loose.number}.\n\nLeft where they are, not added: PROJ-9 (#${taken.number} is in epic #${other.number}).`,
    ]);
  });

  it("leaves a Jira epic whose children couldn't be listed a task, and says what to check", async () => {
    const { create, run, jobs } = setup({ runImport: ticketEpic([], 0) });
    const done = await run(create("PROJ-7").id);
    expect(done).toMatchObject({ kind: "task", title: "One-page checkout", import: { status: "done" } });
    expect(notes(done)[0]).toContain("none of its child issues could be listed");
    expect(notes(done)[0]).toContain("tools its tracker may use");
    expect(jobs).toHaveLength(1);
  });

  it("imports at most 50 children and says how many there are", async () => {
    const keys = Array.from({ length: 50 }, (_, i) => `PROJ-${100 + i}`);
    const { run, create } = setup({ runImport: ticketEpic(keys, 120) });
    const epic = await run(create("PROJ-7").id);
    expect(epic.children).toHaveLength(50);
    expect(notes(epic)).toEqual([
      "PROJ-7 has 120 tasks; only the first 50 were imported. Add the rest by pasting their keys or URLs.",
    ]);
  });

  it("keeps the epic when a child's import fails", async () => {
    const base = ticketEpic(["PROJ-8", "PROJ-9"]);
    const { run, create } = setup({
      runImport: (job) => (keyOf(job) === "PROJ-9" ? Promise.reject(new Error("no access")) : base(job)),
    });
    const epic = await run(create("PROJ-7").id);
    expect(epic.kind).toBe("epic");
    expect(sorted(epic.children.map((c) => c.import?.status))).toEqual(["done", "failed"]);
  });

  it("leaves a task that can't be an epic as it is, and says why", async () => {
    const { s, create, run, jobs } = setup({ runImport: ticketEpic(["PROJ-8"]) });
    const task = create("PROJ-7");
    s.tasks.update(task.id, { priority: true }, "user");
    const done = await run(task.id);
    expect(done).toMatchObject({ kind: "task", title: "One-page checkout", children: [], import: { status: "done" } });
    expect(notes(done)).toEqual([
      "PROJ-7 is an epic with 1 task, but this task can't become an epic: it is a priority. Its tasks weren't imported.",
    ]);
    expect(jobs).toHaveLength(1);
  });
});

describe("importing a milestone", () => {
  const sorted = (values: string[]) => [...values].sort((a, b) => a.localeCompare(b));
  const MILESTONE = "https://github.com/acme/app/milestone/7";
  const gh = (n: number) => `https://github.com/acme/app/issues/${n}`;
  const summarised = (job: AgentRun) =>
    Promise.resolve(
      summaryOf(job) === "milestone 7"
        ? { ...outcome, title: "Ship the new checkout", labels: ["epic-ish"] }
        : { ...outcome, title: `Do #${summaryOf(job)?.replace("issue ", "") ?? "?"}` },
    );

  it("summarises it into an epic whose open issues each import on their own", async () => {
    const { create, run, jobs } = setup({
      runImport: summarised,
      listMilestoneIssues: () => Promise.resolve([gh(1), gh(2)]),
    });
    const epic = await run(create(MILESTONE).id);
    expect(epic).toMatchObject({
      kind: "epic",
      title: "Ship the new checkout",
      import: { status: "done" },
    });
    expect(epic.links[0]).toMatchObject({ kind: "url", url: MILESTONE });
    expect(summaryOf(jobs[0]!)).toBe("milestone 7");
    expect(jobs[0]!.prompt).toContain("Title: Checkout v2\nDescription:\nThe new checkout.");
    expect(sorted(jobs.slice(1).map((j) => summaryOf(j) ?? ""))).toEqual(["issue 1", "issue 2"]);
    expect(sorted(epic.children.map((c) => c.title))).toEqual(["Do #1", "Do #2"]);
    expect(epic.children.every((c) => c.import?.status === "done")).toBe(true);
  });

  it("uses the milestone as written when the model can't summarise it", async () => {
    const { s, create, run, warnings } = setup({
      runImport: (job) =>
        summaryOf(job) === "milestone 7" ? Promise.reject(new Error("CLI crashed")) : Promise.resolve(outcome),
      listMilestoneIssues: () => Promise.resolve([gh(1)]),
    });
    const epic = await run(create(MILESTONE).id);
    expect(epic).toMatchObject({
      kind: "epic",
      title: "Checkout v2",
      description: "The new checkout.",
      labels: [],
    });
    expect(warnings).toContain(
      `[import] ${MILESTONE}: summarising on engine failed, using the milestone as written: CLI crashed`,
    );
    s.settings.update({ issueImportEnabled: false });
    const plain = await run(create(MILESTONE).id);
    expect(plain.title).toBe("Checkout v2");
  });

  it("fails the import when the milestone or its issues can't be read", async () => {
    const unread = setup({
      getMilestone: () => Promise.reject(new Error("Could not read acme/app milestone 7: Not Found")),
    });
    const task = await unread.run(unread.create(MILESTONE).id);
    expect(task).toMatchObject({
      kind: "task",
      import: {
        status: "failed",
        error: "Could not read acme/app milestone 7: Not Found",
      },
    });
    expect(unread.jobs).toEqual([]);

    const noIssues = setup({
      listMilestoneIssues: () => Promise.reject(new Error("rate limited")),
    });
    expect((await noIssues.run(noIssues.create(MILESTONE).id)).import).toMatchObject({
      status: "failed",
      error: "rate limited",
    });
  });

  it("queues at most 50 of its issues and gives the total", async () => {
    const { create, run, jobs } = setup({
      listMilestoneIssues: () => Promise.resolve(Array.from({ length: 60 }, (_, i) => gh(i + 1))),
    });
    const epic = await run(create(MILESTONE).id);
    expect(epic.children).toHaveLength(50);
    expect(jobs).toHaveLength(51);
    expect(epic.events.filter((e) => e.type === "note").map((e) => String(e.payload.text))).toEqual([
      "acme/app milestone 7 has 60 open issues; only the first 50 were imported. Add the rest by pasting their keys or URLs.",
    ]);
  });
});

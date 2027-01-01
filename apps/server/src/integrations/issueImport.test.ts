import { type AgentHarness, harnessCliSetting, type ImportAnswer, type TicketSystem } from "@repo/contracts";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { TEST_JIRA } from "../test/fixtures.ts";
import { createTestHarness } from "../test/harness.ts";

import type { AgentRun } from "../fleet/runner/agentOperation.ts";
import type { ImportMachineNeed, ImportMachinePick } from "../fleet/cortex/importMachine.ts";
import { importOperations } from "../fleet/runner/importOperations.ts";
import type { ClaudeMcpListing, ImportOutcome } from "./agents/headlessImport.ts";
import { createIssueImporter, type IssueDetails } from "./issueImport.ts";
import type { RunModelUsage } from "./usage/runUsage.ts";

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

  it("uses the issue as written, without running the model, when import is turned off", async () => {
    const { s, create, run, jobs } = setup();
    s.settings.update({ issueImportEnabled: false });
    const done = await run(create(GH_URL).id);
    expect(done).toMatchObject({ title: issue.title, import: { status: "done" } });
    expect(jobs).toEqual([]);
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

  it("still runs when the MCP servers couldn't be listed, denying writes on the system's own server", async () => {
    const { create, run, warnings, jobs } = setup({
      listServers: () => Promise.reject(new Error("claude not found")),
    });
    const done = await run(create("PROJ-7").id);
    expect(done.import).toMatchObject({ status: "done" });
    expect(warnings.join()).toContain("claude not found");
    expect(jobs[0]!.deniedTools).toContain("mcp__jira__create*");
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

  it("fails a ticket import when import is turned off, saying so", async () => {
    const off = setup();
    off.s.settings.update({ issueImportEnabled: false });
    const disabled = await off.run(off.create("PROJ-7").id);
    expect(disabled.import?.error).toContain("turned off");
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

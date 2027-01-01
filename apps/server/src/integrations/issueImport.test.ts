import { type AgentHarness, harnessCliSetting, type ImportAnswer, type TicketSystem } from "@repo/contracts";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { TEST_JIRA } from "../test/fixtures.ts";
import { createTestHarness } from "../test/harness.ts";

import type { AgentRun } from "../fleet/runner/agentOperation.ts";
import type { ImportMachineNeed, ImportMachinePick } from "../fleet/cortex/importMachine.ts";
import { importOperations } from "../fleet/runner/importOperations.ts";
import type { ClaudeMcpListing, ImportOutcome } from "./agents/headlessImport.ts";
import { createIssueImporter, type IssueDetails, MAX_IMPORT_ATTEMPTS } from "./issueImport.ts";
import type { RunModelUsage } from "./usage/runUsage.ts";

// The importer on Cortex sends each import's agent to a machine (docs/features/issue-import.md#on-a-machine). Here the
// machine is the real pair of import operations, run in-process with a fake agent, so what the agent is given and what
// the task ends up with are both checked; fleet/cortex/importMachine.test.ts covers which machine it goes to.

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
    getIssue?: (ref: { number: number }) => Promise<IssueDetails>;
    /** Sub-issue URLs by the parent issue's number; none by default. */
    listSubIssues?: (ref: { number: number }) => Promise<string[]>;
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
  } = {},
) {
  const s = createTestHarness().services;
  const project = s.projects.create({ title: "Alpha", repository: "github.com/acme/alpha" });
  s.settings.update({ ticketSystems: [JIRA], providers: [{ id: "claude-code", enabled: true }] });
  const jobs: AgentRun[] = [];
  const warnings: string[] = [];
  const needs: ImportMachineNeed[] = [];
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
    listClaudeMcp: () => (opts.listServers ? opts.listServers() : Promise.resolve(opts.servers ?? ["jira"])),
    userMcpServers: (provider) => Promise.resolve(opts.installed?.[provider] ?? null),
    log,
  });
  const importer = createIssueImporter({
    services: () => s,
    issues: {
      getIssue: opts.getIssue ?? (() => Promise.resolve(issue)),
      listSubIssues: opts.listSubIssues ?? (() => Promise.resolve([])),
      getMilestone: () => Promise.resolve({ title: "Checkout v2", description: "The new checkout." }),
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
      async run(_machineId, spec, args) {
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
  });
  const create = (sourceUrl: string) => s.tasks.create({ projectId: project.id, sourceUrl });
  const run = async (taskId: string) => {
    importer.start(taskId);
    await importer.idle();
    return s.tasks.detail(taskId);
  };
  return { s, project, importer, jobs, warnings, needs, create, run };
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

  it("picks up pending imports after a restart, and gives up on one that restarts keep cutting short", async () => {
    const { s, create, importer, jobs } = setup();
    const resumed = create(GH_URL);
    const stuck = create("https://github.com/acme/app/issues/46");
    for (let i = 0; i < MAX_IMPORT_ATTEMPTS; i++) s.imports.claim(stuck.id);
    importer.resume();
    await importer.idle();
    expect(s.tasks.summary(resumed.id).import?.status).toBe("done");
    expect(s.tasks.summary(stuck.id).import).toMatchObject({
      status: "failed",
      error: expect.stringContaining("Gave up"),
    });
    expect(jobs.map(summaryOf)).toEqual(["issue 45"]);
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
  const notes = (task: { events: Array<{ type: string; payload: Record<string, unknown> }> }) =>
    task.events.filter((e) => e.type === "note").map((e) => String(e.payload.text));

  const gh = (n: number) => `https://github.com/acme/app/issues/${n}`;
  const MILESTONE = "https://github.com/acme/app/milestone/7";
  it.each([
    { kind: "a Jira epic", url: "PROJ-7", ref: (n: number) => `PROJ-${n}`, total: 120, skipped: 2 },
    { kind: "a GitHub issue with sub-issues", url: GH_URL, ref: gh, total: 60, skipped: 0 },
    { kind: "a milestone", url: MILESTONE, ref: gh, total: 60, skipped: 0 },
  ])(
    "turns $kind into an epic of at most 50, each child once and imported on its own",
    async ({ url, ref, total, skipped }) => {
      const listed = Array.from({ length: 60 }, (_, i) => ref(101 + i));
      const asked: number[] = [];
      const unreadable = 105;
      const { s, project, create, run, jobs } = setup({
        runImport: (job) => {
          if (keyOf(job) === ref(unreadable)) return Promise.reject(new Error("no access"));
          // What isn't a ticket came from the model, not Jira: a GitHub URL would be read with the user's gh.
          const children = [listed[9]!, "not a key", gh(99), ...listed];
          return keyOf(job) === "PROJ-7"
            ? Promise.resolve({ ...outcome, title: "Parent", epic: { children, total } })
            : Promise.resolve({ ...outcome, title: jobs.length === 1 ? "Parent" : "Child" });
        },
        getIssue: ({ number }) =>
          number === unreadable ? Promise.reject(new Error("no access")) : Promise.resolve(issue),
        listSubIssues: ({ number }) => {
          asked.push(number);
          // A sub-issue with its own: epics don't nest, so it isn't even asked.
          return Promise.resolve(number === 45 ? listed : [gh(900)]);
        },
        listMilestoneIssues: () => Promise.resolve(listed),
      });
      const linked = (n: number, extra: { projectId?: string; epicId?: string } = {}) =>
        s.tasks.create({ projectId: project.id, title: `Linked ${n}`, links: [{ value: ref(n) }], ...extra });
      const loose = linked(101);
      const other = s.tasks.createEpic({ projectId: project.id, title: "Other epic" }, [], "user");
      const taken = linked(102, { epicId: other.id });
      const archived = linked(103);
      s.tasks.update(archived.id, { archived: true }, "user");
      linked(104, { projectId: s.projects.create({ title: "Beta", repository: "github.com/acme/beta" }).id });

      const epic = await run(create(url).id);
      expect(epic).toMatchObject({ kind: "epic", title: "Parent", import: { status: "done" } });
      // All but the one in the other epic: archived and another project's are new tasks here.
      const children = new Map(epic.children.map((c) => [c.id, c]));
      expect(children.size).toBe(49);
      expect(children.get(loose.id)?.title).toBe("Linked 101");
      expect(s.tasks.summary(taken.id).parent?.id).toBe(other.id);
      expect(children.has(archived.id)).toBe(false);
      const made = epic.children.filter((c) => c.id !== loose.id);
      expect(made.every((c) => c.kind === "task" && c.links.length === 1)).toBe(true);
      const ended = (status: string) => made.filter((c) => c.import?.status === status).length;
      expect([ended("done"), ended("failed")]).toEqual([47, 1]);
      // Each run costs money: one for the parent and one a child made here.
      expect(jobs.length).toBeLessThanOrEqual(1 + made.length);
      expect(asked).toEqual(url === GH_URL ? [45] : []);
      const [note, ...more] = notes(epic);
      expect(more).toEqual([]);
      expect(note).toContain(`moved into this epic: #${loose.number}.`);
      expect(note).toContain(`(#${taken.number} is in epic #${other.number})`);
      expect(note).toMatch(new RegExp(`has ${total} .*; only the first 50 were imported`));
      expect(/Skipped (\d+) child issues/.exec(note!)?.[1] ?? "0").toBe(String(skipped));
    },
  );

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
});

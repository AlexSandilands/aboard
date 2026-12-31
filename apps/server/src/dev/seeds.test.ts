import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BRAND,
  codeBranch,
  planScreenshots,
  prMergeAction,
  taskTarget,
  waitsForPick,
  waitsToStart,
  type TaskSummary,
} from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createContext } from "../context.ts";
import { readInstanceId } from "../instance.ts";
import { whyNotStarting } from "../sail/automations/whyNotStarting.ts";
import { SCENARIOS, seedDatabase, type ScenarioName } from "./seeds.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * What a scenario seeds, read back through a fresh app. Seeded once per scenario for the whole file: the tests only read
 * it, and seeding a board and building its context again for each one took over 15 s a test on a busy Windows runner.
 */
const seededOnce = new Map<ScenarioName, ReturnType<typeof seedFresh>>();
function seeded(scenario: ScenarioName) {
  let result = seededOnce.get(scenario);
  if (!result) {
    result = seedFresh(scenario);
    seededOnce.set(scenario, result);
  }
  return result;
}

/** A Cortex's context on a seeded data dir, as the sandbox's server opens it. */
const cortexOn = (dbPath: string) =>
  createContext({
    role: "cortex",
    dbPath,
    port: 0,
    webPort: 0,
    token: null,
    t3Home: "/nonexistent",
    pollers: false,
    userHome: "/nonexistent",
    sessionDirs: {
      claudeDir: "/nonexistent/.claude",
      copilotDir: "/nonexistent/.copilot",
      antigravityDir: "/nonexistent/.gemini/antigravity-cli",
      antigravityAppDir: "/nonexistent/.gemini/antigravity",
      codexHome: "/nonexistent/.codex",
    },
  });

/** Seeds `scenario` as the sandbox does, with this computer's runner (`thisComputer: false` leaves it out). */
function seedFresh(scenario: ScenarioName, { thisComputer = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-seed-`));
  dirs.push(dir);
  const dbPath = join(dir, "data.sqlite");
  seedDatabase(dbPath, scenario, {
    ...(thisComputer ? { thisComputer: { homeDir: join(dir, "runner"), folder: dir } } : {}),
    // Its full size is for measuring only, and slow to seed and read back.
    largeStatsSize: { tasks: 60, logbookEntries: 2_000, runs: 200, commits: 300 },
  });
  // Read now: the data dir goes once the test that seeded it ends.
  const runnerId = readInstanceId(join(dir, "runner"));
  const ctx = cortexOn(dbPath);
  const projects = ctx.services.projects.list();
  const machines = ctx.services.fleet.list();
  const tasks = ctx.services.tasks.summaries({ includeArchived: true });
  const details = tasks.map((t) => ctx.services.tasks.detail(t.id));
  const runs = tasks.flatMap((t) => ctx.services.sail.runsForTask(t.id));
  const suggestions = ctx.services.suggestions.list();
  // Of its machines only a made-up one that never connects can't take a task: the other is this computer's runner.
  const why = (t: TaskSummary) =>
    whyNotStarting(
      ctx.services,
      t.id,
      new Date(),
      () => (t.runOn ? "It is away" : null),
      () => false,
    );
  const notStarting = Object.fromEntries(tasks.map((t) => [t.title, why(t)?.about]));
  ctx.db.close();
  return { dir, runnerId, projects, machines, tasks, details, runs, suggestions, notStarting };
}

describe("seed scenarios", () => {
  // The stats scenario seeds twelve weeks of history and took 19 s on a busy Windows runner, over the default.
  it.each(Object.keys(SCENARIOS) as ScenarioName[])(
    "%s seeds a fresh data dir",
    (scenario) => {
      // The branches scenario is one task about its branches (and one without), the machine one a few to hand over,
      // the handback one a few a machine holds or held, the merging one a PR for each way a merge goes.
      const small = ["branches", "machine", "handback", "moving", "merging"].includes(scenario);
      expect(seeded(scenario).tasks.length).toBeGreaterThan(small ? 1 : 5);
    },
    60_000,
  );

  it("working has tasks with an agent at work, waiting and only open, and one on a machine that is away", () => {
    const { tasks } = seeded("working");
    const statuses = tasks.flatMap((t) =>
      t.links.flatMap((l) => (l.kind === "t3_thread" || l.kind === "agent_session" ? [l.snapshot?.status] : [])),
    );
    expect(new Set(statuses)).toEqual(new Set(["working", "waiting", "busy", "running", "input", "done"]));
    expect(tasks.filter((t) => t.priority)).toHaveLength(2);
    expect(tasks.find((t) => t.hold)?.hold?.machineName).toBe("Engine");
  });

  it("moving has a task moving to Laptop and one taken back, each waiting for Engine", () => {
    const { tasks } = seeded("moving");
    const moving = tasks.filter((t) => t.moving).map((t) => [t.title, t.moving?.fromName, t.hold?.machineName ?? null]);
    expect(moving).toEqual([
      ["Split the checkout into steps", "Engine", "Laptop"],
      ["Retry failed card payments", "Engine", null],
    ]);
  });

  it("starting has 19 tasks an agent flagged that wait for a yes, one of them changed after an earlier one", () => {
    const { tasks, details } = seeded("starting");
    const waiting = tasks.filter(waitsToStart);
    expect(waiting).toHaveLength(19);
    const cancelled = details.filter((t) => t.events.some((entry) => entry.type === "approval_cancelled"));
    expect(cancelled.map((t) => t.title)).toEqual(["Remember the chosen delivery slot"]);
    expect(waiting.filter((t) => t.autoMerge)).toHaveLength(2);
    expect(waiting.filter((t) => t.mockupFirst)).toHaveLength(1);
    expect(waiting.filter((t) => t.runOn)).toHaveLength(5);
  });

  it("not-starting has a planned task for each reason Sail doesn't start one", () => {
    expect(seeded("not-starting").notStarting).toEqual({
      "Planned in a chat that is over": undefined,
      "Its planning chat still works": "working",
      "Its planning session can't be read": "unsure",
      "Its one try failed": "attempt",
      "Waits for another task": "task",
      "Set to run on a machine that is away": "machine",
      "In a project where Start planned is off": "sail",
      "Started by Sail, at work on this computer": undefined,
    });
  });

  it("epics has an epic for each delivery state, and tasks with many links", () => {
    const { tasks } = seeded("epics");
    const epics = tasks.filter((t) => t.kind === "epic");
    expect(epics.map((t) => [t.status, t.integrationMerge?.merged ?? null])).toEqual(
      expect.arrayContaining([
        ["review", false],
        ["done", true],
        ["in_progress", true],
        ["planned", null],
      ]),
    );
    expect(Math.max(...epics.map((t) => t.links.length))).toBeGreaterThanOrEqual(8);
    expect(tasks.find((t) => t.title === "Five sessions and three PRs")?.links).toHaveLength(8);
  });

  it("puts a project with a folder on this computer's runner, and every other one by repository", () => {
    const { dir, runnerId, projects, machines } = seeded("basic");
    // The machine the runner becomes when it joins, by the id the seed gave its data dir.
    expect(machines).toHaveLength(1);
    expect(runnerId).toBe(machines[0]!.instanceId);
    expect(projects.map((p) => [p.title, p.repository, p.onMachine?.folder ?? null])).toEqual([
      ["Web shop", null, dir],
      ["Billing API", "github.com/acme/billing-api", null],
    ]);
    expect(projects[0]!.onMachine?.machineId).toBe(machines[0]!.id);
    // Without the runner, by repository too.
    const alone = seedFresh("basic", { thisComputer: false });
    expect(alone.machines).toEqual([]);
    expect(alone.projects.map((p) => p.repository)).toEqual(["github.com/acme/shop", "github.com/acme/billing-api"]);
    // Each scenario's projects have a repository of their own, or a folder on the runner, and never one of the Cortex.
    for (const scenario of Object.keys(SCENARIOS) as ScenarioName[]) {
      for (const p of seeded(scenario).projects) {
        const keyed = p.title === "Flat" ? true : Boolean(p.repository ?? p.onMachine);
        expect([scenario, p.title, p.workspaceRoot, keyed]).toEqual([scenario, p.title, null, true]);
      }
    }
  });

  it("basic fills every column with epics and a dependency chain", () => {
    const { tasks, details } = seeded("basic");
    expect(new Set(tasks.map((t) => t.status))).toEqual(
      new Set(["backlog", "planned", "in_progress", "review", "done"]),
    );
    expect(tasks.filter((t) => t.status === "done" && !t.archivedAt).length).toBeGreaterThan(5);
    expect(tasks.some((t) => t.archivedAt)).toBe(true);
    expect(tasks.some((t) => t.stepStatuses.includes("blocked"))).toBe(true);
    expect(details.some((t) => t.status === "backlog" && t.phases.length > 0)).toBe(true);
    const epic = details.find((t) => t.title === "One-page checkout");
    expect(new Set(epic?.children.map((c) => c.status))).toEqual(new Set(["backlog", "in_progress", "review"]));
    expect(epic?.status).toBe("backlog");
    const finished = details.filter((t) => t.kind === "epic" && t.status === "done");
    expect(finished.length).toBeGreaterThan(1);
    expect(finished.every((t) => t.children.length > 0)).toBe(true);
    const blocked = tasks.filter((t) => t.blocked);
    expect(blocked.length).toBeGreaterThanOrEqual(3);
    expect(new Set(blocked.map((t) => t.projectId)).size).toBeGreaterThan(1);
    expect(tasks.some((t) => t.blockedBy.some((b) => b.status === "done"))).toBe(true);
    expect(tasks.some((t) => t.blocks.length > 0 && t.blockedBy.length > 0)).toBe(true);
  });

  it("merging has tasks flagged merge it, each with its own reason and one ready", () => {
    const { details } = seeded("merging");
    const flagged = details.filter((t) => t.autoMerge === true);
    expect(Object.fromEntries(flagged.map((t) => [t.title, t.notMerging?.reason]))).toEqual({
      "Show prices with tax": "Into main is off for this project in Merge ready PRs",
      "Send receipts by email": undefined,
      "Round totals to the cent": "its checks are pending",
      "Number invoices per year": expect.stringMatching(/^GitHub says PR #\d+ is blocked: a required check or rule/),
      "Refund part of an order": expect.stringContaining("goes into release/2027-payments-provider-migration"),
      "Export invoices as PDF": expect.stringContaining("it still needs an approving review, and"),
      "Drop the old price endpoint": expect.stringContaining("goes into main"),
      "Backport the rounding fix": undefined,
      "Sign outgoing webhooks": expect.stringContaining("release/3.9"),
      "Name the build in the footer": expect.stringContaining("Into main is off"),
      "Reword the cookie banner": "a reviewer asks for the user's sign-off: sign off the new wording",
      "Let customers close their account": expect.stringMatching(
        /^Review PRs found 2 point.*, and a reviewer asks for/,
      ),
      "Shorten the welcome email": undefined,
    });
    const target = (title: string) => {
      const { branch, source } = taskTarget(details.find((t) => t.title === title)!);
      return [branch, source];
    };
    expect(target("Rate-limit the public API")).toEqual(["develop", "project"]);
    expect(target("Backport the rounding fix")).toEqual(["release/4.2", "task"]);
    expect(target("Log requests at the gateway")).toEqual(["feature/gateway", "epic"]);
    const done = details.find((t) => t.title === "Compress API responses")!;
    expect([done.status, codeBranch(done, null)]).toEqual(["done", "develop"]);
  });

  it("merging has a Mockup first task that waits for the pick", () => {
    const { tasks } = seeded("merging");
    expect(tasks.filter(waitsForPick).map((t) => t.title)).toEqual(["Redesign the product page"]);
  });

  it("merging has a ready PR, a busy one, a stuck one and those GitHub holds back", () => {
    const { tasks } = seeded("merging");
    const byTitle = new Map(
      tasks.filter((t) => t.status === "review" && t.autoMerge !== true).map((t) => [t.title, t]),
    );
    expect([...byTitle.keys()].toSorted()).toEqual([
      "Add a size guide to product pages",
      "Ask for a phone number at sign-up",
      "Cache the product images",
      "Look up a gift card's balance",
      "Remember the last used address",
      "Rename the account page",
      "Retry failed card payments",
      "Sort orders by total",
    ]);
    expect(byTitle.get("Add a size guide to product pages")?.attention).toEqual([]);
    expect(byTitle.get("Cache the product images")?.links).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "t3_thread", snapshot: expect.objectContaining({ status: "working" }) }),
      ]),
    );
    expect(byTitle.get("Retry failed card payments")?.attention.map((a) => a.kind)).toEqual(
      expect.arrayContaining(["pr_conflict", "pr_checks_failing"]),
    );
  });

  it("dense has a full project, one with an epic across every column, fifteen spread or in backlog, and one card", () => {
    const { tasks } = seeded("dense");
    const byProject = new Map<string, typeof tasks>();
    for (const t of tasks) byProject.set(t.projectId, [...(byProject.get(t.projectId) ?? []), t]);
    // Single card, the epic's (5 loose, the epic, 5 children), 15 in backlog, 15 spread, and the full one.
    expect([...byProject.values()].map((list) => list.length).sort((a, b) => a - b)).toEqual([1, 11, 15, 15, 100]);
    const full = [...byProject.values()].find((list) => list.length === 100)!;
    for (const status of ["backlog", "planned", "in_progress", "review", "done"]) {
      expect(full.filter((t) => t.status === status)).toHaveLength(20);
    }
    const epicChildren = tasks.filter((t) => t.parent?.title === "Rework onboarding");
    expect(new Set(epicChildren.map((t) => t.status)).size).toBe(5);
  });

  it("huge has six projects of a hundred cards across every column, each with an epic", () => {
    const { tasks } = seeded("huge");
    const cards = tasks.filter((t) => t.kind !== "epic");
    expect(cards).toHaveLength(600);
    expect(new Set(cards.map((t) => t.projectId)).size).toBe(6);
    for (const status of ["backlog", "planned", "in_progress", "review", "done"]) {
      expect(cards.filter((t) => t.status === status)).toHaveLength(120);
    }
    expect(tasks.filter((t) => t.kind === "epic")).toHaveLength(6);
  });

  it("screenshots has a task with three captions, a ui one with none and one with a file gone", () => {
    const { details } = seeded("screenshots");
    const inReview = details.filter((t) => t.status === "review");
    expect(inReview.map((t) => planScreenshots(t.phases).map((s) => s.caption))).toEqual([
      ["Cart with three items, light", "The same cart, dark", "Phone width: the pay button stays in view"],
      [],
      ["Pay button before", "Pay button after"],
    ]);
    expect(inReview.map((t) => t.screenshots)).toEqual([3, 0, 2]);
    expect(inReview.every((t) => t.labels.includes("ui"))).toBe(true);
  });

  it("review covers every round status and finding severity", () => {
    const { details } = seeded("review");
    const rounds = details.flatMap((t) => t.reviews);
    expect(new Set(rounds.map((r) => r.status))).toEqual(
      new Set(["pending", "running", "stalled", "submitted", "failed"]),
    );
    const findings = rounds.flatMap((r) => r.findings);
    expect(new Set(findings.map((f) => f.severity))).toEqual(new Set(["blocking", "major", "minor", "nit"]));
    expect(new Set(findings.map((f) => f.status))).toEqual(new Set(["open", "fixed", "wont_fix"]));
    // The Reviews section with both kinds, and with one waiting for the user.
    const both = details.find((t) => t.title === "Local rounds, then pull request reviews")!;
    expect(both.reviews).toHaveLength(2);
    expect(both.awaitsSignOff).toHaveLength(1);
  });

  it("stats spreads finished tasks and runs over the weeks", async () => {
    const dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-seed-`));
    dirs.push(dir);
    const dbPath = join(dir, "data.sqlite");
    seedDatabase(dbPath, "stats", { thisComputer: { homeDir: join(dir, "runner"), folder: dir } });
    const ctx = cortexOn(dbPath);
    const stats = await ctx.services.stats.weekly(12);
    // The run history page has Orchestrate and custom-automation runs with answers across projects to page through.
    const agentRuns = ctx.services.sail.history({ automation: "orchestrate", limit: 100 });
    ctx.db.close();
    expect(agentRuns.runs.length).toBeGreaterThan(30);
    expect(new Set(agentRuns.runs.map((r) => r.projectId)).size).toBeGreaterThan(1);
    expect(agentRuns.runs.some((r) => r.output !== null)).toBe(true);
    const completed = stats.series.tasks_completed!;
    expect(completed.values.filter((n) => (n ?? 0) > 0).length).toBeGreaterThan(8);
    expect(stats.series["cycle_time.in_progress_to_done"]!.total).toBeGreaterThan(0);
    expect(stats.series["sail.runs"]!.total).toBeGreaterThan(40);
    // Priced from the seeded LiteLLM list on disk, with nothing fetched.
    expect(stats.prices).toMatchObject({ source: "litellm", status: "cached" });
    // Finished tasks built by several models, in several tiers, with planning, review and fixes.
    const { byBuild, byPlanAndBuild } = stats.models;
    expect(new Set(byBuild.map((g) => g.buildModel)).size).toBeGreaterThan(2);
    expect(new Set(byBuild.map((g) => g.tier)).size).toBeGreaterThan(2);
    expect(byPlanAndBuild.length).toBeGreaterThan(byBuild.length);
    for (const phase of ["plan", "build", "review", "fixes"] as const) {
      expect(byBuild.some((g) => g.phases[phase].meanCostUsd > 0)).toBe(true);
    }
    expect(byBuild.some((g) => g.fixAttemptsPerTask > 0)).toBe(true);
    // Seeding plus the stats read (which spawns git for commits) took 17 s on a busy Windows runner, over the default.
  }, 60_000);

  it("threads seeds PR, T3 thread and session snapshots, flags and merge controls", () => {
    const { details } = seeded("threads");
    const links = details.flatMap((t) => t.links);
    const snapshotStates = links.flatMap((l) =>
      l.kind === "pr" && l.snapshot
        ? [l.snapshot.state]
        : l.kind === "t3_thread" && l.snapshot
          ? [l.snapshot.status]
          : [],
    );
    expect(snapshotStates).toEqual(expect.arrayContaining(["open", "draft", "merged", "closed", "working", "input"]));
    expect(links.some((l) => l.kind === "pr" && !l.snapshot)).toBe(true);
    // A task flagged from three sections at once, and a failed import.
    const task = details.find((t) => t.title === "Several flags at once");
    expect(task?.attention.map((a) => a.kind)).toEqual(["blocked_step", "session_failed", "pr_checks_failing"]);
    expect(details.filter((t) => t.attention.some((a) => a.kind === "import_failed"))).toHaveLength(1);
    // An agent session in each status, and one beside a T3 thread.
    const sessions = details.flatMap((t) => t.links.filter((l) => l.kind === "agent_session"));
    expect(sessions.map((l) => (l.kind === "agent_session" ? (l.snapshot?.status ?? null) : null))).toEqual(
      expect.arrayContaining(["busy", "idle", "not_running", "running", "finished", "failed", null]),
    );
    const withThread = details.find((t) => t.title === "Session inside a T3 thread");
    expect(withThread?.links.map((l) => l.kind).sort()).toEqual(["agent_session", "t3_thread"]);
    // Tasks with many sessions, with and without a T3 thread.
    const kinds = (title: string) =>
      details.find((t) => t.title === title)?.links.filter((l) => l.kind === "agent_session").length;
    expect(kinds("Many sessions, no T3 thread")).toBe(5);
    expect(kinds("Many sessions beside a T3 thread")).toBe(4);
    const thread = details
      .find((t) => t.title === "Many sessions beside a T3 thread")
      ?.links.find((l) => l.kind === "t3_thread");
    expect(thread?.kind === "t3_thread" && thread.snapshot?.title).toBe("Build the cart");
    // Every merge control on Review PRs.
    const actions = details.flatMap((t) =>
      t.links.flatMap((l) => (l.kind === "pr" ? [prMergeAction(t.status, l.snapshot)] : [])),
    );
    expect(actions).toEqual(expect.arrayContaining(["merge", "auto", "armed", null]));
    const hosts = details.flatMap((t) => t.links.flatMap((l) => (l.kind === "pr" && l.ref ? [l.ref.host] : [])));
    expect(hosts).toContain("github.example.com");
  });

  it("showcase seeds the demo board", () => {
    const { tasks, details, suggestions, runs } = seeded("showcase");
    // Labels, PRs, threads, review and a blocked step across projects.
    expect(new Set(tasks.map((t) => t.projectId)).size).toBeGreaterThanOrEqual(4);
    expect(new Set(tasks.map((t) => t.status))).toEqual(
      new Set(["backlog", "planned", "in_progress", "review", "done"]),
    );
    expect(tasks.some((t) => t.labels.length > 0)).toBe(true);
    expect(tasks.some((t) => t.stepStatuses.includes("blocked"))).toBe(true);
    const kinds = details.flatMap((t) => t.links.map((l) => l.kind));
    expect(kinds).toEqual(expect.arrayContaining(["pr", "t3_thread", "ticket"]));
    expect(details.some((t) => t.reviews.some((r) => r.findings.some((f) => f.severity === "blocking")))).toBe(true);
    // The demo's epic: a blocker in progress freeing three Sail-flagged planned tasks.
    const epic = tasks.find((t) => t.kind === "epic" && t.title === "One-page checkout")!;
    const children = tasks.filter((t) => t.parent?.id === epic.id);
    expect(new Set(children.map((t) => t.status))).toEqual(
      new Set(["backlog", "planned", "in_progress", "review", "done"]),
    );
    const blocker = children.find((t) => t.status === "in_progress")!;
    expect(blocker.stepStatuses.filter((s) => s !== "done")).toHaveLength(2);
    expect(blocker.blockedBy).toHaveLength(1);
    const freed = children.filter((t) => t.status === "planned");
    expect(freed).toHaveLength(3);
    for (const task of freed) {
      expect(task).toMatchObject({ sail: true, blocked: true });
      expect(task.blockedBy.map((b) => b.id)).toEqual([blocker.id]);
    }
    const next = children.find((t) => t.status === "backlog")!;
    expect(next.blockedBy).toHaveLength(2);
    // A suggested change waiting for the user, and one already rejected.
    expect(suggestions.open).toBe(1);
    expect(suggestions.items.map((i) => [i.target.kind, i.status])).toEqual([
      ["automation", "open"],
      ["automation", "rejected"],
    ]);
    // Sail history: a finished run, a failed one that needs attention, and a dry run.
    expect(runs.some((r) => r.status === "succeeded" && r.threadUrl && r.costUsd)).toBe(true);
    expect(runs.some((r) => r.status === "failed" && r.needsAttention && r.error)).toBe(true);
    expect(runs.some((r) => r.dryRun && r.status === "skipped")).toBe(true);
  });
});

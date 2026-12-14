import {
  FIX_GAVE_UP_KEY_PREFIX,
  MAIN_HOLD_KEY_PREFIX,
  SAIL_FIX_PRS,
  SAIL_MERGE_EPIC_PRS,
  type SailEngineSettings,
  type SailModeRow,
  type Digest,
  type DigestList,
  type SailOverview,
  type SailRun,
  type SailScopeEntry,
  type SailStatus,
  type BoardSnapshot,
  type OrchestrateState,
} from "@repo/contracts";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { orchestrate } from "../sail/automations/orchestrate.ts";
import { defineAutomation } from "../sail/types.ts";
import { createTestHarness } from "../test/harness.ts";

const archive = defineAutomation({
  key: "archive",
  title: "Archive",
  description: "Archives old Done tasks.",
  needsAgent: false,
  schema: z.object({ days: z.number().int().min(1) }),
  fields: [{ key: "days", label: "After", kind: "number", min: 1, unit: "days" }],
  defaults: { days: 14 },
  check: () => [],
  act: () => ({}),
});

// Acts on no task in an epic, so an epic can't switch it.
const projectWide = defineAutomation({
  key: "project_wide",
  title: "Project-wide",
  description: "Acts per project.",
  needsAgent: false,
  epicScope: false,
  needsRepo: true,
  schema: z.object({}),
  fields: [],
  defaults: {},
  check: () => [],
  act: () => ({}),
});

function setup(opts: { withProjectWide?: boolean } = {}) {
  const automations = opts.withProjectWide ? [archive, projectWide] : [archive];
  const h = createTestHarness({ integrations: { automations } });
  const project = h.services.projects.create({ title: "P", workspaceRoot: "/work/p" });
  return { ...h, project };
}

describe("Sail REST routes", () => {
  it("serves the catalogue and engine settings, and validates engine updates", async () => {
    const h = setup();
    const overview = (await (await h.request("/api/sail")).json()) as SailOverview;
    expect(overview).toMatchObject({
      paused: false,
      engine: {
        maxConcurrent: 1,
        dryRun: false,
        quietHours: { enabled: false },
        agentDefaults: { runner: "auto", budgetUsd: 5 },
      },
      automations: [{ key: "archive", needsAgent: false, epicScope: true, defaults: { days: 14 } }],
    });

    const res = await h.request("/api/sail/engine", {
      method: "PATCH",
      json: { maxConcurrent: 2, quietHours: { enabled: true, start: "21:30" }, agentDefaults: { timeoutMinutes: 30 } },
    });
    expect((await res.json()) as SailEngineSettings).toMatchObject({
      maxConcurrent: 2,
      quietHours: { enabled: true, start: "21:30", end: "07:00" },
      agentDefaults: { runner: "auto", budgetUsd: 5, timeoutMinutes: 30, t3Access: "default" },
    });
    for (const json of [
      { maxConcurrent: 0 },
      { quietHours: { start: "25:00" } },
      { agentDefaults: { runner: "cloud" } },
      { agentDefaults: { budgetUsd: 0 } },
    ]) {
      expect((await h.request("/api/sail/engine", { method: "PATCH", json })).status).toBe(400);
    }
  });

  it("pauses and resumes, publishing sail.changed, and the board snapshot carries it", async () => {
    const h = setup();
    const paused = (await (await h.request("/api/sail/pause", { method: "POST" })).json()) as SailStatus;
    expect(paused).toEqual({ paused: true, active: [] });
    expect(h.events.at(-1)).toEqual({ type: "sail.changed", sail: { paused: true, active: [] } });
    expect(((await (await h.request("/api/board")).json()) as BoardSnapshot).sail.paused).toBe(true);
    await h.request("/api/sail/resume", { method: "POST" });
    expect(h.services.sail.status().paused).toBe(false);
  });

  it("carries what each queued and running run does and since when, in sail.changed and the snapshot", async () => {
    const h = setup();
    const task = h.services.tasks.create({ projectId: h.project.id, title: "T" });
    const record = (key: string) =>
      h.services.sail.record({
        automation: "archive",
        candidate: { dedupeKey: key, summary: `archive ${key}`, taskId: task.id, projectId: h.project.id },
        dryRun: false,
      })!;
    const first = record("a");
    const second = record("b");
    const started = h.services.sail.start(first.id);
    expect(started.startedAt).not.toBeNull();

    const active = [
      {
        id: first.id,
        status: "running",
        summary: "archive a",
        createdAt: first.createdAt,
        startedAt: started.startedAt,
      },
      { id: second.id, status: "queued", summary: "archive b", createdAt: second.createdAt, startedAt: null },
    ].map((run) => expect.objectContaining(run));
    const event = h.events.findLast((e) => e.type === "sail.changed");
    expect(event?.type === "sail.changed" && event.sail.active).toEqual(expect.arrayContaining(active));
    const board = (await (await h.request("/api/board")).json()) as BoardSnapshot;
    expect(board.sail.active).toHaveLength(2);
    expect(board.sail.active).toEqual(expect.arrayContaining(active));
  });

  it("marks the active runs that only look at a PR, and says how an agent runs", () => {
    const h = setup();
    const task = h.services.tasks.create({ projectId: h.project.id, title: "T" });
    const record = (automation: string, dedupeKey: string) =>
      h.services.sail.record({
        automation,
        candidate: { dedupeKey, summary: "s", taskId: task.id, projectId: h.project.id },
        dryRun: false,
      })!;
    const hold = record(SAIL_MERGE_EPIC_PRS, `${MAIN_HOLD_KEY_PREFIX}l:head:reason`);
    const gaveUp = record(SAIL_FIX_PRS, `${FIX_GAVE_UP_KEY_PREFIX}l`);
    const fix = record(SAIL_FIX_PRS, "fix:pr:l:head");
    h.services.sail.start(fix.id);
    h.services.sail.update(fix.id, { runner: "headless" });

    const active = new Map(h.services.sail.status().active.map((run) => [run.id, run]));
    expect(active.get(hold.id)).toMatchObject({ checksOnly: true, runner: null });
    expect(active.get(gaveUp.id)).toMatchObject({ checksOnly: true });
    expect(active.get(fix.id)).toMatchObject({ checksOnly: false, runner: "headless" });
  });

  it("serves Orchestrate's state in a project and takes Run now, refusing with the reason", async () => {
    const h = createTestHarness({ integrations: { automations: [orchestrate] } });
    const project = h.services.projects.create({ title: "P", workspaceRoot: "/work/p" });
    const path = `/api/sail/orchestrate/${project.id}`;
    const state = (await (await h.request(path)).json()) as OrchestrateState;
    expect(state).toMatchObject({ enabled: false, everyMinutes: 30, hold: "off", requestedAt: null, lastRun: null });

    const refused = await h.request(`${path}/run`, { method: "POST" });
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain("Orchestrate is off in P");

    await h.request("/api/sail/board/orchestrate", { method: "PUT", json: { mode: "on" } });
    const run = await h.request(`${path}/run`, { method: "POST" });
    expect(run.status).toBe(202);
    expect(((await run.json()) as OrchestrateState).requestedAt).not.toBeNull();
    expect(h.events.at(-1)?.type).toBe("sail.changed");
    expect((await h.request("/api/sail/orchestrate/missing")).status).toBe(404);
  });

  it("sets switches per scope and shows what inherit resolves to", async () => {
    const h = setup();
    const put = (path: string, json: unknown) => h.request(path, { method: "PUT", json });
    expect((await put("/api/sail/board/archive", { mode: "on", config: { days: 7 } })).status).toBe(200);

    const lane = (await (await h.request(`/api/sail/projects/${h.project.id}`)).json()) as SailScopeEntry[];
    expect(lane).toEqual([
      {
        automation: "archive",
        mode: "inherit",
        config: {},
        lastOnMode: null,
        enabled: true,
        preview: false,
        source: "board",
        effectiveConfig: { days: 7 },
      },
    ]);

    const off = await put(`/api/sail/projects/${h.project.id}/archive`, { mode: "off", config: { days: 2 } });
    expect((await off.json()) as SailScopeEntry[]).toMatchObject([
      { mode: "off", enabled: false, source: "project", effectiveConfig: { days: 2 } },
    ]);

    // Back to inherit with no config of its own: the row goes.
    await put(`/api/sail/projects/${h.project.id}/archive`, { mode: "inherit", config: {} });
    expect(h.db.prepare("SELECT count(*) AS n FROM sail_settings").get()).toEqual({ n: 1 });
  });

  it("lists every switch that is set at any scope, and none that only holds config", async () => {
    const h = setup();
    const epic = h.services.tasks.createEpic({ projectId: h.project.id, title: "E" }, [], "agent");
    const put = (path: string, json: unknown) => h.request(path, { method: "PUT", json });
    const modes = async () => (await (await h.request("/api/sail/modes")).json()) as SailModeRow[];
    expect(await modes()).toEqual([]);

    await put("/api/sail/board/archive", { mode: "on" });
    await put(`/api/sail/projects/${h.project.id}/archive`, { mode: "off" });
    await put(`/api/sail/projects/${h.project.id}/epics/${epic.id}/archive`, { mode: "on" });
    expect(await modes()).toEqual([
      { scopeKind: "board", scopeId: null, automation: "archive", mode: "on" },
      { scopeKind: "epic", scopeId: epic.id, automation: "archive", mode: "on" },
      { scopeKind: "project", scopeId: h.project.id, automation: "archive", mode: "off" },
    ]);

    // A row that only holds config is Inherit, so it isn't a switch.
    await put(`/api/sail/projects/${h.project.id}/archive`, { mode: "inherit", config: { days: 3 } });
    expect((await modes()).map((m) => m.scopeKind)).toEqual(["board", "epic"]);
  });

  it("takes Preview at every scope and remembers the last on-mode through Off", async () => {
    const h = setup();
    const epic = h.services.tasks.createEpic({ projectId: h.project.id, title: "E" }, [], "agent");
    const put = (path: string, mode: string) =>
      h.request(`/api/sail/${path}/archive`, { method: "PUT", json: { mode } });
    const entry = async (res: Response) => ((await res.json()) as SailScopeEntry[])[0]!;

    expect(await entry(await put("board", "preview"))).toMatchObject({
      mode: "preview",
      enabled: true,
      preview: true,
      lastOnMode: "preview",
      source: "board",
    });
    // Inherit shows the board's Preview.
    const project = (await (await h.request(`/api/sail/projects/${h.project.id}`)).json()) as SailScopeEntry[];
    expect(project[0]).toMatchObject({ mode: "inherit", enabled: true, preview: true, source: "board" });
    expect(await entry(await put(`projects/${h.project.id}`, "on"))).toMatchObject({
      preview: false,
      lastOnMode: "on",
    });
    expect(await entry(await put(`projects/${h.project.id}/epics/${epic.id}`, "preview"))).toMatchObject({
      enabled: true,
      preview: true,
      source: "epic",
    });

    // The board's Off saves inherit, and the row stays to remember Preview for the switch.
    expect(await entry(await put("board", "inherit"))).toMatchObject({
      mode: "inherit",
      enabled: false,
      lastOnMode: "preview",
    });
    expect(h.db.prepare("SELECT mode, last_on_mode FROM sail_settings WHERE scope_kind = 'board'").get()).toEqual({
      mode: "inherit",
      last_on_mode: "preview",
    });
  });

  it("rejects unknown automations, scopes, config keys and bad values", async () => {
    const h = setup();
    const put = (path: string, json: unknown) => h.request(path, { method: "PUT", json });
    expect((await put("/api/sail/board/nope", { mode: "on" })).status).toBe(404);
    expect((await put("/api/sail/projects/missing/archive", { mode: "on" })).status).toBe(404);
    expect((await put("/api/sail/board/archive", { mode: "sometimes" })).status).toBe(400);
    expect((await put("/api/sail/board/archive", { config: { weeks: 2 } })).status).toBe(400);
    expect((await put("/api/sail/board/archive", { config: { days: 0 } })).status).toBe(400);
  });

  it("serves an epic's switches, resolved through its project and the board", async () => {
    const h = setup();
    const epic = h.services.tasks.createEpic({ projectId: h.project.id, title: "E" }, [], "agent");
    const path = `/api/sail/projects/${h.project.id}/epics/${epic.id}`;
    await h.request("/api/sail/board/archive", { method: "PUT", json: { mode: "on", config: { days: 7 } } });
    await h.request(`/api/sail/projects/${h.project.id}/archive`, {
      method: "PUT",
      json: { config: { days: 3 } },
    });

    const inherited = (await (await h.request(path)).json()) as SailScopeEntry[];
    expect(inherited).toEqual([
      {
        automation: "archive",
        mode: "inherit",
        config: {},
        lastOnMode: null,
        enabled: true,
        preview: false,
        source: "board",
        effectiveConfig: { days: 3 },
      },
    ]);

    const off = await h.request(`${path}/archive`, { method: "PUT", json: { mode: "off", config: { days: 1 } } });
    expect((await off.json()) as SailScopeEntry[]).toMatchObject([
      { mode: "off", enabled: false, source: "epic", effectiveConfig: { days: 1 } },
    ]);
    // The project's own entry is untouched.
    const project = (await (await h.request(`/api/sail/projects/${h.project.id}`)).json()) as SailScopeEntry[];
    expect(project).toMatchObject([{ enabled: true, source: "board", effectiveConfig: { days: 3 } }]);

    await h.request(`${path}/archive`, { method: "PUT", json: { mode: "inherit", config: {} } });
    expect(h.db.prepare("SELECT count(*) AS n FROM sail_settings WHERE scope_kind = 'epic'").get()).toEqual({
      n: 0,
    });
  });

  it("describes which automations an epic can switch, leaves the others out of its scope and refuses to set them", async () => {
    const h = setup({ withProjectWide: true });
    const overview = (await (await h.request("/api/sail")).json()) as SailOverview;
    expect(overview.automations.map((a) => [a.key, a.epicScope])).toEqual([
      ["archive", true],
      ["project_wide", false],
    ]);
    expect(overview.automations.map((a) => [a.key, a.needsRepo])).toEqual([
      ["archive", false],
      ["project_wide", true],
    ]);

    const epic = h.services.tasks.createEpic({ projectId: h.project.id, title: "E" }, [], "agent");
    const path = `/api/sail/projects/${h.project.id}/epics/${epic.id}`;
    const entries = (await (await h.request(path)).json()) as SailScopeEntry[];
    expect(entries.map((e) => e.automation)).toEqual(["archive"]);
    // The board and the project still list both.
    const project = (await (await h.request(`/api/sail/projects/${h.project.id}`)).json()) as SailScopeEntry[];
    expect(project.map((e) => e.automation)).toEqual(["archive", "project_wide"]);

    const refused = await h.request(`${path}/project_wide`, { method: "PUT", json: { mode: "on" } });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: { message: string } }).error.message).toMatch(/doesn't apply to epics/);
    expect((await h.request(`${path}/archive`, { method: "PUT", json: { mode: "on" } })).status).toBe(200);
    expect(h.db.prepare("SELECT automation FROM sail_settings").all()).toEqual([{ automation: "archive" }]);
  });

  it("ignores an epic row for an automation that stops applying to epics", () => {
    const h = setup({ withProjectWide: true });
    const epic = h.services.tasks.createEpic({ projectId: h.project.id, title: "E" }, [], "agent");
    // A row left from before the flag was set.
    h.db
      .prepare(
        "INSERT INTO sail_settings VALUES ('epic', ?, 'project_wide', 'on', '{}', '2026-01-01T00:00:00.000Z', 'on', NULL)",
      )
      .run(epic.id);
    const automation = h.services.sail.automations().find((a) => a.key === "project_wide")!;
    expect(h.services.sail.resolve(automation, h.project.id, epic.id).enabled).toBe(false);
    expect(h.services.sail.projectsWithEpicOn(automation).size).toBe(0);
  });

  it("only accepts an epic that is in the project", async () => {
    const h = setup();
    const other = h.services.projects.create({ title: "Q", workspaceRoot: "/work/q" });
    const epic = h.services.tasks.createEpic({ projectId: other.id, title: "E" }, [], "agent");
    const task = h.services.tasks.create({ projectId: h.project.id, title: "T" });
    const put = (path: string) => h.request(path, { method: "PUT", json: { mode: "on" } });
    const base = `/api/sail/projects/${h.project.id}/epics`;
    // An epic of another project, a plain task, and an id that doesn't exist.
    for (const id of [epic.id, task.id, "missing"]) {
      expect((await h.request(`${base}/${id}`)).status).toBe(404);
      expect((await put(`${base}/${id}/archive`)).status).toBe(404);
    }
    expect((await put(`/api/sail/projects/missing/epics/${epic.id}/archive`)).status).toBe(404);
    expect(() => h.services.sail.scope("epic", epic.id)).toThrow(/not found/);
    expect(h.db.prepare("SELECT count(*) AS n FROM sail_settings").get()).toEqual({ n: 0 });
  });

  it("drops an epic's switches when the epic is deleted", () => {
    const h = setup();
    const epic = h.services.tasks.createEpic({ projectId: h.project.id, title: "E" }, [], "agent");
    h.services.sail.setScope("epic", epic.id, "archive", { mode: "on" }, h.project.id);
    h.services.tasks.update(epic.id, { archived: true }, "user");
    h.services.tasks.delete([epic.id], {}, "user");
    h.services.tasks.purge([epic.id], "user");
    expect(h.db.prepare("SELECT count(*) AS n FROM sail_settings").get()).toEqual({ n: 0 });
  });

  it("drops a project's switches when the project is deleted", () => {
    const h = setup();
    h.services.sail.setScope("project", h.project.id, "archive", { mode: "on" });
    h.services.projects.delete(h.project.id);
    expect(h.db.prepare("SELECT count(*) AS n FROM sail_settings").get()).toEqual({ n: 0 });
  });

  it("lists runs by task or project, newest first", async () => {
    const h = setup();
    const task = h.services.tasks.create({ projectId: h.project.id, title: "T" });
    for (const key of ["a", "b"]) {
      h.services.sail.record({
        automation: "archive",
        candidate: { dedupeKey: key, summary: `archive ${key}`, taskId: task.id, projectId: h.project.id },
        dryRun: false,
      });
    }
    const byTask = (await (await h.request(`/api/sail/runs?taskId=%23${task.number}`)).json()) as SailRun[];
    expect(byTask.map((r) => r.dedupeKey)).toHaveLength(2);
    const byProject = await h.request(`/api/sail/runs?projectId=${h.project.id}&limit=1`);
    expect(((await byProject.json()) as SailRun[]).length).toBe(1);
    expect((await h.request("/api/sail/runs")).status).toBe(400);
  });

  it("dismisses a flagged run once, and refuses an unflagged or unknown one", async () => {
    const h = setup();
    const task = h.services.tasks.create({ projectId: h.project.id, title: "T" });
    const run = (key: string, flagged: boolean) => {
      const made = h.services.sail.record({
        automation: "archive",
        candidate: { dedupeKey: key, summary: key, taskId: task.id, projectId: h.project.id },
        dryRun: false,
      })!;
      h.services.sail.start(made.id);
      return h.services.sail.finish(made.id, flagged ? { status: "failed", needsAttention: true } : {});
    };
    const fine = run("fine", false);
    const flagged = run("flagged", true);
    const dismiss = (id: string) => h.request(`/api/sail/runs/${id}/dismiss`, { method: "POST" });

    expect((await dismiss(fine.id)).status).toBe(409);
    expect((await dismiss("nope")).status).toBe(404);
    const done = await dismiss(flagged.id);
    expect(done.status).toBe(200);
    expect(((await done.json()) as SailRun).dismissedAt).not.toBeNull();
    // Idempotent: a second tab dismissing the same flag is not an error.
    expect((await dismiss(flagged.id)).status).toBe(200);
  });
});

describe("Digest REST routes", () => {
  const put = (h: ReturnType<typeof createTestHarness>, config: Record<string, unknown>) =>
    h.request("/api/sail/board/digest", { method: "PUT", json: { mode: "on", config } });

  it("makes a plain digest on request, lists it unread newest first, and marks it read", async () => {
    const h = createTestHarness();
    const project = h.services.projects.create({ title: "P", workspaceRoot: "/work/p" });
    h.services.tasks.create({
      projectId: project.id,
      title: "T",
      plan: { phases: [{ title: "a", steps: [{ title: "b" }] }] },
    });
    expect(await (await h.request("/api/sail/digests")).json()).toEqual({ items: [], unread: 0 });

    const made = await h.request("/api/sail/digests", { method: "POST" });
    expect(made.status).toBe(201);
    const { digest } = (await made.json()) as { digest: Digest };
    expect(digest).toMatchObject({ mode: "plain", trigger: "manual", readAt: null });
    expect(digest.bodyMd).toContain("# Digest:");

    const list = (await (await h.request("/api/sail/digests")).json()) as DigestList;
    expect(list).toMatchObject({ items: [{ id: digest.id }], unread: 1 });
    const read = await h.request(`/api/sail/digests/${digest.id}/read`, { method: "POST" });
    expect(((await read.json()) as Digest).readAt).not.toBeNull();
    expect(((await (await h.request("/api/sail/digests")).json()) as DigestList).unread).toBe(0);
    expect((await h.request("/api/sail/digests/nope/read", { method: "POST" })).status).toBe(404);
  });

  it("answers 202 while an agent writes it, and 409 for a second request meanwhile", async () => {
    let release: ((stdout: string) => void) | null = null;
    const h = createTestHarness({
      integrations: { runAgent: () => new Promise((resolve) => (release = resolve)) },
    });
    h.services.settings.update({ providers: [{ id: "claude-code", enabled: true }] });
    const project = h.services.projects.create({ title: "P", workspaceRoot: "/work/p" });
    h.services.tasks.create({
      projectId: project.id,
      title: "T",
      plan: { phases: [{ title: "a", steps: [{ title: "b" }] }] },
    });
    const task = h.services.tasks.summaries({})[0]!;
    h.services.tasks.move(task.id, { status: "in_progress" }, "agent");
    expect((await put(h, { mode: "summarised" })).status).toBe(200);

    const started = await h.request("/api/sail/digests", { method: "POST" });
    expect(started.status).toBe(202);
    expect(await started.json()).toEqual({ digest: null });
    expect((await h.request("/api/sail/digests", { method: "POST" })).status).toBe(409);
    // The agent starts once its folder is made.
    await vi.waitFor(() => expect(release).not.toBeNull());
    release!(JSON.stringify({ type: "result", subtype: "success", result: "All quiet.", total_cost_usd: 0.1 }));
    await h.integrations.digestsIdle();
    const list = (await (await h.request("/api/sail/digests")).json()) as DigestList;
    expect(list.items).toMatchObject([{ mode: "summarised", bodyMd: "All quiet.\n", costUsd: 0.1 }]);
  });

  it("describes the settings, and refuses a time or skill that isn't one", async () => {
    const h = createTestHarness();
    const overview = (await (await h.request("/api/sail")).json()) as SailOverview;
    const entry = overview.automations.find((a) => a.key === "digest")!;
    expect(entry).toMatchObject({
      needsAgent: false,
      epicScope: false,
      defaults: { mode: "plain", time: "09:00", weekdaysOnly: false },
    });
    expect(entry.fields.map((f) => f.kind)).toEqual([
      "select",
      "time",
      "boolean",
      "skill",
      "number",
      "number",
      "model",
    ]);

    expect((await put(h, { time: "9am" })).status).toBe(400);
    expect((await put(h, { mode: "chatty" })).status).toBe(400);
    expect((await put(h, { skill: { source: "global" } })).status).toBe(400);
    expect((await put(h, { time: "07:30", weekdaysOnly: true })).status).toBe(200);
  });
});

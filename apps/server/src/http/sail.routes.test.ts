import { type SailOverview, type SailScopeEntry, type SailStatus, type BoardSnapshot } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { defineAutomation } from "../sail/types.ts";
import { createTestHarness } from "../test/harness.ts";
import { signInBrowser } from "../test/signIn.ts";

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

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

/**
 * Sail's switches decide what tasks are started with, so on Cortex only the owner changes them, signed in with a
 * browser: `request` is that browser's.
 */
async function asOwnerBrowser<H extends ReturnType<typeof createTestHarness>>(h: H) {
  const browser = await signInBrowser(h);
  return { ...h, request: browser.request };
}

async function setup(opts: { withProjectWide?: boolean } = {}) {
  const automations = opts.withProjectWide ? [archive, projectWide] : [archive];
  const h = await asOwnerBrowser(createTestHarness({ integrations: { automations } }));
  const project = h.services.projects.create({
    title: "P",
    repository: "github.com/acme/p",
  });
  return { ...h, project };
}

describe("Sail REST routes", () => {
  it("pauses and resumes, publishing sail.changed, and the board snapshot carries it", async () => {
    const h = await setup();
    const paused = (await (await h.request("/api/sail/pause", { method: "POST" })).json()) as SailStatus;
    expect(paused).toEqual({ paused: true, active: [] });
    expect(h.events.at(-1)).toEqual({
      type: "sail.changed",
      sail: { paused: true, active: [] },
    });
    expect(((await (await h.request("/api/board")).json()) as BoardSnapshot).sail.paused).toBe(true);
    await h.request("/api/sail/resume", { method: "POST" });
    expect(h.services.sail.status().paused).toBe(false);
  });

  it("sets switches per scope and shows what inherit resolves to", async () => {
    const h = await setup();
    const put = (path: string, json: unknown) => h.request(path, { method: "PUT", json });
    expect(
      (
        await put("/api/sail/board/archive", {
          mode: "on",
          config: { days: 7 },
        })
      ).status,
    ).toBe(200);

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

    const off = await put(`/api/sail/projects/${h.project.id}/archive`, {
      mode: "off",
      config: { days: 2 },
    });
    expect((await off.json()) as SailScopeEntry[]).toMatchObject([
      {
        mode: "off",
        enabled: false,
        source: "project",
        effectiveConfig: { days: 2 },
      },
    ]);

    // Back to inherit with no config of its own: the row goes.
    await put(`/api/sail/projects/${h.project.id}/archive`, {
      mode: "inherit",
      config: {},
    });
    expect(h.db.prepare("SELECT count(*) AS n FROM sail_settings").get()).toEqual({ n: 1 });
  });

  it("takes Preview at every scope and remembers the last on-mode through Off", async () => {
    const h = await setup();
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
    expect(project[0]).toMatchObject({
      mode: "inherit",
      enabled: true,
      preview: true,
      source: "board",
    });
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

  it("serves an epic's switches, resolved through its project and the board", async () => {
    const h = await setup();
    const epic = h.services.tasks.createEpic({ projectId: h.project.id, title: "E" }, [], "agent");
    const path = `/api/sail/projects/${h.project.id}/epics/${epic.id}`;
    await h.request("/api/sail/board/archive", {
      method: "PUT",
      json: { mode: "on", config: { days: 7 } },
    });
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

    const off = await h.request(`${path}/archive`, {
      method: "PUT",
      json: { mode: "off", config: { days: 1 } },
    });
    expect((await off.json()) as SailScopeEntry[]).toMatchObject([
      {
        mode: "off",
        enabled: false,
        source: "epic",
        effectiveConfig: { days: 1 },
      },
    ]);
    // The project's own entry is untouched.
    const project = (await (await h.request(`/api/sail/projects/${h.project.id}`)).json()) as SailScopeEntry[];
    expect(project).toMatchObject([{ enabled: true, source: "board", effectiveConfig: { days: 3 } }]);

    await h.request(`${path}/archive`, {
      method: "PUT",
      json: { mode: "inherit", config: {} },
    });
    expect(h.db.prepare("SELECT count(*) AS n FROM sail_settings WHERE scope_kind = 'epic'").get()).toEqual({
      n: 0,
    });
  });

  it("describes which automations an epic can switch, leaves the others out of its scope and refuses to set them", async () => {
    const h = await setup({ withProjectWide: true });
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

    const refused = await h.request(`${path}/project_wide`, {
      method: "PUT",
      json: { mode: "on" },
    });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: { message: string } }).error.message).toMatch(/doesn't apply to epics/);
    expect(
      (
        await h.request(`${path}/archive`, {
          method: "PUT",
          json: { mode: "on" },
        })
      ).status,
    ).toBe(200);
    expect(h.db.prepare("SELECT automation FROM sail_settings").all()).toEqual([{ automation: "archive" }]);
  });

  it("ignores an epic row for an automation that stops applying to epics", async () => {
    const h = await setup({ withProjectWide: true });
    const epic = h.services.tasks.createEpic({ projectId: h.project.id, title: "E" }, [], "agent");
    // A row left from before the flag was set.
    h.db
      .prepare(
        "INSERT INTO sail_settings VALUES ('epic', ?, 'project_wide', 'on', '{}', '2026-01-01T00:00:00.000Z', 'on')",
      )
      .run(epic.id);
    const automation = h.services.sail.automations().find((a) => a.key === "project_wide")!;
    expect(h.services.sail.resolve(automation, h.project.id, epic.id).enabled).toBe(false);
    expect(h.services.sail.projectsWithEpicOn(automation).size).toBe(0);
  });

  it("only accepts an epic that is in the project", async () => {
    const h = await setup();
    const other = h.services.projects.create({
      title: "Q",
      repository: "github.com/acme/q",
    });
    const epic = h.services.tasks.createEpic({ projectId: other.id, title: "E" }, [], "agent");
    const task = h.services.tasks.create({
      projectId: h.project.id,
      title: "T",
    });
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

  it("drops an epic's switches when the epic is deleted", async () => {
    const h = await setup();
    const epic = h.services.tasks.createEpic({ projectId: h.project.id, title: "E" }, [], "agent");
    h.services.sail.setScope("epic", epic.id, "archive", { mode: "on" }, h.project.id);
    h.services.tasks.update(epic.id, { archived: true }, "user");
    h.services.tasks.delete([epic.id], {}, "user");
    h.services.tasks.purge([epic.id], "user");
    expect(h.db.prepare("SELECT count(*) AS n FROM sail_settings").get()).toEqual({ n: 0 });
  });

  it("drops a project's switches when the project is deleted", async () => {
    const h = await setup();
    h.services.sail.setScope("project", h.project.id, "archive", {
      mode: "on",
    });
    h.services.projects.delete(h.project.id);
    expect(h.db.prepare("SELECT count(*) AS n FROM sail_settings").get()).toEqual({ n: 0 });
  });
});

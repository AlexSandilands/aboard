import { type SailScopeEntry, type SailStatus, type BoardSnapshot } from "@repo/contracts";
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

  it("resolves an epic's switches through its project and the board, and takes only those of its own", async () => {
    const h = await setup({ withProjectWide: true });
    const epic = h.services.tasks.createEpic({ projectId: h.project.id, title: "E" }, [], "agent");
    const entries = async (path: string) => (await (await h.request(path)).json()) as SailScopeEntry[];
    const put = (path: string, json: unknown) => h.request(path, { method: "PUT", json });
    const lane = `/api/sail/projects/${h.project.id}`;
    const own = `${lane}/epics/${epic.id}`;
    await put("/api/sail/board/archive", { mode: "on", config: { days: 7 } });
    await put(`${lane}/archive`, { config: { days: 3 } });
    // The automation that acts on no task in an epic isn't in its list, and a switch for it is refused.
    expect(await entries(own)).toEqual([
      expect.objectContaining({
        automation: "archive",
        mode: "inherit",
        enabled: true,
        source: "board",
        effectiveConfig: { days: 3 },
      }),
    ]);
    const refused = await put(`${own}/project_wide`, { mode: "on" });
    expect([refused.status, await refused.text()]).toEqual([400, expect.stringContaining("doesn't apply to epics")]);

    const off = (await (await put(`${own}/archive`, { mode: "off", config: { days: 1 } })).json()) as SailScopeEntry[];
    expect(off).toMatchObject([{ mode: "off", enabled: false, source: "epic", effectiveConfig: { days: 1 } }]);
    expect((await entries(lane)).find((e) => e.automation === "archive")).toMatchObject({
      enabled: true,
      source: "board",
      effectiveConfig: { days: 3 },
    });

    // An epic of another project, a plain task, and an id that doesn't exist.
    const other = h.services.projects.create({ title: "Q", repository: "github.com/acme/q" });
    const theirs = h.services.tasks.createEpic({ projectId: other.id, title: "E" }, [], "agent");
    const task = h.services.tasks.create({ projectId: h.project.id, title: "T" });
    for (const id of [theirs.id, task.id, "missing"]) {
      expect((await h.request(`${lane}/epics/${id}`)).status).toBe(404);
      expect((await put(`${lane}/epics/${id}/archive`, { mode: "on" })).status).toBe(404);
    }
    const kept = "SELECT automation, scope_id FROM sail_settings WHERE scope_kind = 'epic'";
    expect(h.db.prepare(kept).all()).toEqual([{ automation: "archive", scope_id: epic.id }]);
  });

  it("keeps no switch of an epic or project that was deleted, nor minds one an epic can't have any more", async () => {
    const h = await setup({ withProjectWide: true });
    const epic = h.services.tasks.createEpic({ projectId: h.project.id, title: "E" }, [], "agent");
    h.services.sail.setScope("project", h.project.id, "archive", { mode: "on" });
    h.services.sail.setScope("epic", epic.id, "archive", { mode: "on" }, h.project.id);
    // A row left from before the automation stopped applying to epics.
    h.db
      .prepare(
        "INSERT INTO sail_settings VALUES ('epic', ?, 'project_wide', 'on', '{}', '2026-01-01T00:00:00.000Z', 'on')",
      )
      .run(epic.id);
    const automation = h.services.sail.automations().find((a) => a.key === "project_wide")!;
    expect(h.services.sail.resolve(automation, h.project.id, epic.id).enabled).toBe(false);
    expect(h.services.sail.projectsWithEpicOn(automation).size).toBe(0);

    const scopes = () => h.db.prepare("SELECT scope_kind AS kind FROM sail_settings").all();
    h.services.tasks.delete([epic.id], {}, "user");
    h.services.tasks.purge([epic.id], "user");
    expect(scopes()).toEqual([{ kind: "project" }]);
    h.services.projects.delete(h.project.id);
    expect(scopes()).toEqual([]);
  });
});

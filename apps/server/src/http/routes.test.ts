import { ACTOR_HEADER, type ApiErrorBody, type Project, type TaskDetail } from "@repo/contracts";
import { describe, expect, it, vi } from "vitest";
import { createTestHarness } from "../test/harness.ts";
import { signInBrowser } from "../test/signIn.ts";

async function setup() {
  const h = createTestHarness();
  const project = h.services.projects.create({ title: "P" });
  const res = await h.request("/api/tasks", {
    method: "POST",
    json: { projectId: project.id, title: "Later" },
    headers: { [ACTOR_HEADER]: "codex" },
  });
  expect(res.status).toBe(201);
  const task = (await res.json()) as TaskDetail;
  // Settings, projects and what a start is made of are the owner's to change, from a browser.
  const owner = await signInBrowser(h);
  return { ...h, project, task, owner };
}

const errorCode = async (res: Response) => ((await res.json()) as ApiErrorBody).error.code;

describe("REST", () => {
  it("finds tasks by their description, which the board's page doesn't have", async () => {
    const h = await setup();
    const { id } = (await (
      await h.request("/api/tasks", {
        method: "POST",
        json: { projectId: h.task.projectId, title: "Cart", description: "The drawer **re-renders** on every change." },
      })
    ).json()) as TaskDetail;
    const hits = await h.request("/api/tasks/search?q=cart%20re-renders");
    expect(await hits.json()).toEqual([{ id, excerpt: "The drawer re-renders on every change." }]);
    expect((await h.request("/api/tasks/search")).status).toBe(400);
  });

  it("creates with the header actor and fetches by #number", async () => {
    const h = await setup();
    expect(h.task.createdBy).toBe("codex");
    const res = await h.request(`/api/tasks/%23${h.task.number}`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as TaskDetail).id).toBe(h.task.id);
  });

  it("maps domain and validation errors", async () => {
    const h = await setup();
    const missing = await h.request("/api/tasks/999");
    expect(missing.status).toBe(404);
    expect(await errorCode(missing)).toBe("NOT_FOUND");

    const gated = await h.request(`/api/tasks/${h.task.id}/move`, { method: "POST", json: { status: "planned" } });
    expect(gated.status).toBe(422);
    expect(await errorCode(gated)).toBe("PLAN_REQUIRED");

    const stepless = await h.request(`/api/tasks/${h.task.id}/plan`, {
      method: "PUT",
      json: { phases: [{ title: "Tests", steps: [] }] },
    });
    expect(await errorCode(stepless)).toBe("VALIDATION");

    const invalid = await h.request(`/api/tasks/${h.task.id}/move`, { method: "POST", json: { status: "bogus" } });
    expect(invalid.status).toBe(400);
    const body = (await invalid.json()) as ApiErrorBody;
    expect(body.error.code).toBe("VALIDATION");
    expect(Array.isArray(body.error.details)).toBe(true);

    // Agents with older instructions still send the old name for Backlog.
    const old = await h.request(`/api/tasks/${h.task.id}/move`, { method: "POST", json: { status: "idea" } });
    expect(old.status).toBe(200);
    expect(((await old.json()) as TaskDetail).status).toBe("backlog");
    const listed = (await (await h.request("/api/tasks?status=idea")).json()) as TaskDetail[];
    expect(listed.map((t) => [t.id, t.status])).toEqual([[h.task.id, "backlog"]]);

    const malformed = await h.request("/api/projects", {
      method: "POST",
      body: "{nope",
      headers: { "content-type": "application/json" },
    });
    expect(malformed.status).toBe(400);
  });

  it("supports the plan → move → archive flow", async () => {
    const h = await setup();
    const planned = await h.request(`/api/tasks/${h.task.id}/plan`, {
      method: "PUT",
      json: { phases: [{ title: "One", steps: [{ title: "a" }] }] },
    });
    expect(planned.status).toBe(200);
    const moved = await h.request(`/api/tasks/${h.task.number}/move`, {
      method: "POST",
      json: { status: "in_progress" },
    });
    expect(((await moved.json()) as { status: string }).status).toBe("in_progress");
    const flagged = await h.request(`/api/tasks/${h.task.id}`, { method: "PATCH", json: { sail: true } });
    expect(((await flagged.json()) as { sail: boolean | null }).sail).toBe(true);
    const unflagged = await h.request(`/api/tasks/${h.task.id}`, { method: "PATCH", json: { sail: null } });
    expect(((await unflagged.json()) as { sail: boolean | null }).sail).toBeNull();
    const bad = await h.request(`/api/tasks/${h.task.id}`, { method: "PATCH", json: { sail: "on" } });
    expect(bad.status).toBe(400);
    const archived = await h.request(`/api/tasks/${h.task.id}`, { method: "PATCH", json: { archived: true } });
    expect(archived.status).toBe(200);
    const board = (await (await h.request("/api/board")).json()) as { tasks: unknown[]; projects: unknown[] };
    expect(board.tasks).toHaveLength(0);
    expect(board.projects).toHaveLength(1);
  });

  it("archives and unarchives an epic with its Done tasks", async () => {
    const h = await setup();
    const epic = h.services.tasks.createEpic({ projectId: h.project.id, title: "Epic" }, [], "agent");
    const part = h.services.tasks.create({
      projectId: h.project.id,
      title: "Part",
      epicId: epic.id,
      plan: { phases: [{ title: "Do", steps: [{ title: "it" }] }] },
    });
    h.services.tasks.move(part.id, { status: "done" }, "agent");
    const patch = (archived: boolean) => h.request(`/api/tasks/${epic.id}`, { method: "PATCH", json: { archived } });

    expect((await patch(true)).status).toBe(200);
    expect(h.services.tasks.summary(part.id).archivedAt).not.toBeNull();
    expect(((await (await patch(false)).json()) as TaskDetail).status).toBe("done");
    expect(h.services.tasks.summary(part.id).archivedAt).toBeNull();
  });

  it("adds a pasted T3 thread id as a thread link and returns the warning with it", async () => {
    const h = await setup();
    const threadId = "bca46358-2812-4417-93f7-e151c0f96292";
    vi.spyOn(h.integrations, "resolveLinkInput").mockResolvedValue({
      input: { t3Thread: { environmentId: "env-1", threadId } },
      warning: "Linked without checking the thread exists",
    });
    const res = await h.request(`/api/tasks/${h.task.id}/links`, { method: "POST", json: { value: threadId } });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({
      kind: "t3_thread",
      ref: { environmentId: "env-1", threadId },
      warning: "Linked without checking the thread exists",
    });
    // Without a machine to ask T3 Code, a bare id is still not a link.
    vi.restoreAllMocks();
    const unknown = await h.request(`/api/tasks/${h.task.id}/links`, { method: "POST", json: { value: threadId } });
    expect(unknown.status).toBe(409);
    expect(await errorCode(unknown)).toBe("NEEDS_RUNNER");
  });

  it("reads a PR link as soon as it is added, and a task's PRs when its panel opens", async () => {
    const h = await setup();
    const prLinked = vi.spyOn(h.integrations, "prLinked").mockImplementation(() => {});
    const taskViewed = vi.spyOn(h.integrations, "taskViewed").mockResolvedValue();
    const pr = await h.request(`/api/tasks/${h.task.id}/links`, {
      method: "POST",
      json: { value: "https://github.com/o/r/pull/7" },
    });
    expect(pr.status).toBe(201);
    expect(prLinked).toHaveBeenCalledWith(((await pr.json()) as { id: string }).id);
    await h.request(`/api/tasks/${h.task.id}/links`, { method: "POST", json: { value: "https://example.com/doc" } });
    expect(prLinked).toHaveBeenCalledTimes(1);

    const view = await h.request(`/api/tasks/%23${h.task.number}/view`, { method: "POST", json: {} });
    expect(view.status).toBe(204);
    expect(taskViewed).toHaveBeenCalledWith(h.task.id);
    vi.restoreAllMocks();
  });

  it("moves a task to the trash, lists it there, restores it and purges it", async () => {
    const h = await setup();
    const deleted = await h.request(`/api/tasks/%23${h.task.number}`, { method: "DELETE" });
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ deleted: [h.task.id] });
    expect((await h.request(`/api/tasks/${h.task.id}`)).status).toBe(404);
    expect((await (await h.request("/api/tasks?includeArchived=true")).json()) as unknown[]).toHaveLength(0);
    const trash = (await (await h.request("/api/tasks/trash")).json()) as Array<{ id: string; purgeAt: string }>;
    expect(trash.map((t) => t.id)).toEqual([h.task.id]);

    const restored = await h.request("/api/tasks/restore", { method: "POST", json: { tasks: [h.task.id] } });
    expect(await restored.json()).toEqual({ restored: [h.task.id] });
    expect((await h.request(`/api/tasks/${h.task.id}`)).status).toBe(200);

    const bulk = await h.request("/api/tasks/bulk-delete", { method: "POST", json: { tasks: [`#${h.task.number}`] } });
    expect(await bulk.json()).toEqual({ deleted: [h.task.id] });
    const purge = await h.request("/api/tasks/trash/purge", { method: "POST", json: { tasks: [h.task.id] } });
    expect(purge.status).toBe(204);
    expect((await (await h.request("/api/tasks/trash")).json()) as unknown[]).toEqual([]);
  });

  it("deletes an epic with its tasks when asked", async () => {
    const h = await setup();
    const epic = h.services.tasks.create({ projectId: h.project.id, title: "Epic", kind: "epic" });
    const child = h.services.tasks.create({ projectId: h.project.id, title: "Child", epicId: epic.id });
    const res = await h.request(`/api/tasks/${epic.id}?withTasks=1`, { method: "DELETE" });
    expect(((await res.json()) as { deleted: string[] }).deleted.sort()).toEqual([epic.id, child.id].sort());
  });

  it("closes a task by #number reference and validates the pairing", async () => {
    const h = await setup();
    const other = h.services.tasks.create({ projectId: h.project.id, title: "Delivered it" });
    const close = (json: unknown) => h.request(`/api/tasks/${h.task.id}/close`, { method: "POST", json });

    const bad = await close({ resolution: "wont_do", byTask: `#${other.number}` });
    expect(bad.status).toBe(400);
    expect(await errorCode(bad)).toBe("VALIDATION");

    const res = await close({ resolution: "completed", byTask: `#${other.number}` });
    expect(res.status).toBe(200);
    expect((await res.json()) as TaskDetail).toMatchObject({
      status: "done",
      resolution: "completed",
      resolvedBy: { id: other.id },
    });
  });

  it("stores an image project icon and rejects unsafe ones", async () => {
    const h = await setup();
    const icon = { kind: "image", dataUrl: "data:image/png;base64,iVBORw0KGgo=" };
    const saved = await h.owner.request(`/api/projects/${h.project.id}`, { method: "PATCH", json: { icon } });
    expect(saved.status).toBe(200);
    const projects = (await (await h.request("/api/projects")).json()) as Project[];
    expect(projects[0]?.icon).toEqual(icon);

    const svg = await h.owner.request(`/api/projects/${h.project.id}`, {
      method: "PATCH",
      json: { icon: { kind: "image", dataUrl: "data:image/svg+xml;base64,PHN2Zz4=" } },
    });
    expect(await errorCode(svg)).toBe("VALIDATION");
  });

  it("hands out the General project, made again when it was deleted", async () => {
    const h = await setup();
    const first = await h.owner.request("/api/projects/general", { method: "POST", json: {} });
    expect(first.status).toBe(200);
    const general = (await first.json()) as Project;
    expect(general).toMatchObject({ title: "General", workspaceRoot: null });
    const same = (await (
      await h.owner.request("/api/projects/general", { method: "POST", json: {} })
    ).json()) as Project;
    expect(same.id).toBe(general.id);

    await h.owner.request(`/api/projects/${general.id}`, { method: "DELETE" });
    const again = (await (
      await h.owner.request("/api/projects/general", { method: "POST", json: {} })
    ).json()) as Project;
    expect(again.id).not.toBe(general.id);
  });

  it("validates PR merges before reaching GitHub", async () => {
    const h = await setup();
    const link = h.services.links.add(h.task.id, { value: "https://github.com/o/r/pull/1" }, "user");
    const merge = (json: unknown) => h.owner.request(`/api/links/${link.id}/merge`, { method: "POST", json });
    expect(await errorCode(await merge({ action: "merge" }))).toBe("VALIDATION");
    expect(await errorCode(await merge({ action: "squash-it", method: "squash" }))).toBe("VALIDATION");
    const notReview = await merge({ action: "merge", method: "squash" });
    expect(notReview.status).toBe(400);
    expect(((await notReview.json()) as ApiErrorBody).error.message).toMatch(/in Review/);
    expect(
      await errorCode(
        await h.owner.request("/api/links/nope/merge", { method: "POST", json: { action: "disable_auto" } }),
      ),
    ).toBe("NOT_FOUND");
  });

  it("serves settings without the token", async () => {
    const h = await setup();
    const res = await h.owner.request("/api/settings", { method: "PATCH", json: { t3Token: "tok" } });
    expect(await res.json()).toMatchObject({ t3TokenSet: true });
    const status = await h.request("/api/integrations/status");
    expect(await status.json()).toMatchObject({
      t3: { detected: false },
      // A Cortex's GitHub is its GitHub App, not yet connected.
      gitHosts: [{ kind: "github", available: true, authenticated: false }],
    });
  });

  it("stores saved views as one list, drops a repeated id and rejects bad names", async () => {
    const h = await setup();
    const view = (id: string, name: string) => ({ id, name, filters: { status: "review", attention: true } });
    const saved = await h.owner.request("/api/settings", {
      method: "PATCH",
      json: { savedViews: [view("a", " Review queue "), view("a", "Again"), view("b", "Other")] },
    });
    expect(saved.status).toBe(200);
    expect(((await saved.json()) as { savedViews: unknown[] }).savedViews).toEqual([
      view("a", "Review queue"),
      view("b", "Other"),
    ]);
    const read = await h.request("/api/settings");
    expect(await read.json()).toMatchObject({ savedViews: [{ id: "a" }, { id: "b" }] });

    expect(
      await errorCode(
        await h.owner.request("/api/settings", { method: "PATCH", json: { savedViews: [view("c", " ")] } }),
      ),
    ).toBe("VALIDATION");
    const twin = await h.owner.request("/api/settings", {
      method: "PATCH",
      json: { savedViews: [view("a", "Same"), view("b", "same")] },
    });
    expect(await errorCode(twin)).toBe("VALIDATION");
    // A patch that leaves them out keeps them.
    await h.owner.request("/api/settings", { method: "PATCH", json: { githubPolling: false } });
    expect(await (await h.request("/api/settings")).json()).toMatchObject({ savedViews: [{ id: "a" }, { id: "b" }] });
  });

  it("stores the projects the sidebar leaves out, each once", async () => {
    const h = await setup();
    const patch = (json: unknown) => h.owner.request("/api/settings", { method: "PATCH", json });
    expect(await (await h.request("/api/settings")).json()).toMatchObject({ unlistedProjects: [] });
    expect(await (await patch({ unlistedProjects: ["a", "b", "a"] })).json()).toMatchObject({
      unlistedProjects: ["a", "b"],
    });
    expect(await errorCode(await patch({ unlistedProjects: [""] }))).toBe("VALIDATION");
    await patch({ githubPolling: false });
    expect(await (await h.request("/api/settings")).json()).toMatchObject({ unlistedProjects: ["a", "b"] });
  });

  it("stores keybinding overrides, replacing them on each save and refusing bad ones", async () => {
    const h = await setup();
    const patch = (keybindings: unknown) =>
      h.owner.request("/api/settings", { method: "PATCH", json: { keybindings } });
    expect(await (await h.request("/api/settings")).json()).toMatchObject({ keybindings: {} });
    expect(
      await (await patch({ back: { key: "Q" }, "palette.open": { when: "!editableFocus" } })).json(),
    ).toMatchObject({
      keybindings: { back: { key: "q" }, "palette.open": { when: "!editableFocus" } },
    });
    expect(await (await patch({ "idea.new": { key: "c" } })).json()).toMatchObject({
      keybindings: { "idea.new": { key: "c" } },
    });
    const kept = await (await h.request("/api/settings")).json();
    expect((kept as { keybindings: object }).keybindings).toEqual({ "idea.new": { key: "c" } });
    expect((await patch({ back: { key: "ctrl+k" } })).status).toBe(400);
    expect((await patch({ back: { when: "nope" } })).status).toBe(400);
    expect((await patch({ nope: { key: "k" } })).status).toBe(400);
  });

  it("validates T3 thread launches and explains when T3 Code isn't available", async () => {
    const h = await setup();
    const bad = await h.request(`/api/tasks/${h.task.id}/t3-thread`, { method: "POST", json: { prompt: "" } });
    expect(bad.status).toBe(400);
    // T3 Code runs on a machine, never on a Cortex.
    const options = await h.request(`/api/tasks/${h.task.id}/t3-launch-options`);
    expect(options.status).toBe(409);
    expect(((await options.json()) as ApiErrorBody).error.message).toMatch(/^Starting a T3 Code thread needs a runner/);
    expect((await h.request("/api/tasks/missing/t3-launch-options")).status).toBe(404);
  });
});

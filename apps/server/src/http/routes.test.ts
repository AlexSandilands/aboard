import { ACTOR_HEADER, type ApiErrorBody, type Project, type TaskDetail } from "@repo/contracts";
import { describe, expect, it } from "vitest";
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
  it("supports the plan → move → archive flow", async () => {
    const h = await setup();
    const gated = await h.request(`/api/tasks/${h.task.id}/move`, { method: "POST", json: { status: "planned" } });
    expect(gated.status).toBe(422);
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

  it("archives, trashes, restores and purges an epic with its tasks, and no other task", async () => {
    const h = await setup();
    const trashedEpic = (): [string, string] => {
      const other = h.services.tasks.createEpic({ projectId: h.project.id, title: "Other" }, [], "agent");
      const within = h.services.tasks.create({ projectId: h.project.id, title: "Within", epicId: other.id });
      h.services.tasks.delete([other.id], { withTasks: true }, "agent");
      return [other.id, within.id];
    };
    const epic = h.services.tasks.createEpic({ projectId: h.project.id, title: "Epic" }, [], "agent");
    const part = h.services.tasks.create({
      projectId: h.project.id,
      title: "Part",
      epicId: epic.id,
      plan: { phases: [{ title: "Do", steps: [{ title: "it" }] }] },
    });
    h.services.tasks.move(part.id, { status: "done" }, "agent");
    const both = [epic.id, part.id].toSorted();
    const json = async <T>(path: string, init?: Parameters<typeof h.request>[1]) =>
      (await (await h.request(path, init)).json()) as T;
    const patch = (archived: boolean) =>
      json<TaskDetail>(`/api/tasks/${epic.id}`, { method: "PATCH", json: { archived } });
    const ids = async (path: string) => (await json<Array<{ id: string }>>(path)).map((t) => t.id).toSorted();

    expect((await patch(true)).archivedAt).not.toBeNull();
    expect(h.services.tasks.summary(part.id).archivedAt).not.toBeNull();
    expect(await ids("/api/tasks")).toEqual([h.task.id]);
    expect((await patch(false)).status).toBe("done");
    expect(h.services.tasks.summary(part.id).archivedAt).toBeNull();

    const remove = () =>
      json<{ deleted: string[] }>(`/api/tasks/${epic.id}?withTasks=1`, { method: "DELETE" }).then((d) =>
        d.deleted.toSorted(),
      );
    expect(await remove()).toEqual(both);
    expect(await ids("/api/tasks/trash")).toEqual(both);
    await h.request("/api/tasks/restore", { method: "POST", json: { tasks: both } });
    expect(h.services.tasks.summary(part.id).parent?.id).toBe(epic.id);
    expect(await remove()).toEqual(both);
    // The epic takes its task along, which is no reason to refuse when that is named too.
    const purge = (tasks: string[]) => h.request("/api/tasks/trash/purge", { method: "POST", json: { tasks } });
    expect((await purge([epic.id])).status).toBe(204);
    expect(await ids("/api/tasks/trash")).toEqual([]);
    const [second, inSecond] = trashedEpic();
    expect((await purge([second, inSecond])).status).toBe(204);
    expect(await ids("/api/tasks/trash")).toEqual([]);
    expect(await ids("/api/tasks?includeArchived=true")).toEqual([h.task.id]);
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
});

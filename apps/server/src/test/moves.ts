import { mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND, SIGN_IN_PATH } from "@repo/contracts";
import { expect } from "vitest";
import { STAND_IN_PATH } from "../integrations/signIn/standIn.ts";
import type { IntegrationOverrides } from "../integrations/index.ts";
import { boardsServer, type BoardsServer } from "./boards.ts";
import { TEST_SIGN_IN } from "./harness.ts";

// Two real servers on free ports, a computer's board and a Cortex, and the owner's browser between them: for tests of
// moving a board (ADR 0037) and of migrating one (#399).

export const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** A server on a free port: another test running beside this one may take the port first, and then it tries another. */
async function onFreePort(start: (port: number) => Promise<BoardsServer>): Promise<BoardsServer> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await start(await freePort());
    } catch (error) {
      if (attempt >= 5 || (error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
    }
  }
}

export async function computer(overrides: IntegrationOverrides = {}): Promise<BoardsServer> {
  return onFreePort((port) => boardsServer({ port }, overrides));
}

export async function cortex(overrides: IntegrationOverrides = {}): Promise<BoardsServer> {
  return onFreePort((port) => boardsServer({ role: "cortex", signIn: TEST_SIGN_IN, port }, overrides));
}

/** The owner's browser on Cortex: it keeps its cookie and follows nothing by itself. */
export async function ownerBrowser(server: BoardsServer) {
  const cookies = new Map<string, string>();
  const request = async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (cookies.size > 0) headers.set("cookie", [...cookies].map(([n, v]) => `${n}=${v}`).join("; "));
    if (init.method && init.method !== "GET") headers.set("origin", server.server.url);
    headers.set("accept", "text/html");
    const res = await fetch(new URL(path, server.server.url), { ...init, headers, redirect: "manual" });
    for (const line of res.headers.getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(line)!;
      cookies.set(name!, value!);
    }
    return res;
  };
  const started = await request(SIGN_IN_PATH);
  const standIn = new URL(started.headers.get("location")!, server.server.url);
  expect(standIn.pathname).toBe(STAND_IN_PATH);
  const code = `owner.${standIn.searchParams.get("code_challenge")}`;
  const signedIn = await request(
    `/auth/callback?${new URLSearchParams({ state: standIn.searchParams.get("state")!, code }).toString()}`,
  );
  expect(signedIn.status).toBe(302);
  return { request };
}

/** The owner allows the move in the browser, which is then sent on to the computer. */
export async function allow(browser: Awaited<ReturnType<typeof ownerBrowser>>, allowUrl: string, pick?: string) {
  const question = await browser.request(allowUrl);
  expect(question.status).toBe(200);
  const fields = Object.fromEntries(new URL(allowUrl).searchParams);
  const answer = await browser.request("/auth/move", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...fields, decision: "allow", ...(pick ? { cortexBoard: pick } : {}) }).toString(),
  });
  expect(answer.status).toBe(303);
  const back = answer.headers.get("location")!;
  expect(back).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/api\/moves\/allowed\?/);
  // The browser goes there by itself: a navigation, with no Origin.
  const landed = await fetch(back, { redirect: "manual" });
  return { landed, html: await landed.text() };
}

export async function seed(server: BoardsServer) {
  const ctx = server.server.ctx;
  const folder = mkdtempSync(join(tmpdir(), `${BRAND.id}-move-project-`));
  const project = ctx.services.projects.create({
    title: "App",
    workspaceRoot: folder,
    repository: "github.com/acme/app",
  });
  const general = ctx.services.projects.create({ title: "Notes" });
  const epic = ctx.services.tasks.create({ projectId: project.id, title: "Big thing", kind: "epic" });
  const task = ctx.services.tasks.create({
    projectId: project.id,
    title: "Do it",
    description: "With a picture",
    labels: ["ui"],
    epicId: epic.id,
    plan: { context: "Why", phases: [{ title: "One", steps: [{ title: "First" }, { title: "Second" }] }] },
  });
  ctx.services.tasks.create({ projectId: general.id, title: "A note", manual: true });
  const image = ctx.services.attachments.upload({
    taskId: task.id,
    filename: "shot.png",
    mime: "image/png",
    bytes: PNG,
  });
  return { project, task, epic, image, folder };
}

export type MovingContext = NonNullable<ReturnType<BoardsServer["host"]["moving"]["contextOf"]>>;

/** A bit of everything a board carries beside its tasks: reviews, templates, automations, trash, usage, relations. */
export function fill(ctx: MovingContext, projectId: string, taskId: string) {
  const s = ctx.services;
  s.templates.create({
    name: "Weekly review",
    projectId,
    titlePattern: "Review {{date}}",
    labels: ["ops"],
    phases: [{ title: "Review", steps: [{ title: "Read the board" }] }],
  });
  s.reviews.submit(
    taskId,
    { summary: "One issue", findings: [{ severity: "major", title: "Bug", file: "x.ts" }] },
    "rev",
  );
  s.labels.setColor("ui", 120);
  s.tasks.addNote(taskId, "handover", "agent");
  const blocked = s.tasks.create({ projectId, title: "Later", blockedBy: [taskId] });
  const done = s.tasks.create({ projectId, title: "Duplicate" });
  s.tasks.close(done.id, { resolution: "duplicate", byTaskId: taskId }, "agent");
  const trashed = s.tasks.create({ projectId, title: "Thrown away" });
  s.tasks.delete([trashed.id], {}, "user");
  s.customAutomations.create({
    name: "Look back",
    trigger: { kind: "schedule", schedule: { kind: "hourly", everyHours: 6 } },
    action: { kind: "script", language: "python", body: "print(1)\n" },
  });
  ctx.db.exec(`INSERT INTO session_usage (harness, session_id, source_file, day, model, source, task_id, purpose, input,
      output, cache_read, cache_write_5m, cache_write_1h, requests, reported_cost_usd, updated_at) VALUES
    ('claude-code', 's-1', 's-1.jsonl', '2026-10-15', 'claude-opus-5-5', 'transcript', '${taskId}', NULL, 10, 20, 300, 4, 5, NULL, NULL, '2026-10-16T00:00:00.000Z')`);
  return { blocked };
}

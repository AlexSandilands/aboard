import { mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BRAND,
  LOCAL_MOVES_PATH,
  SIGN_IN_PATH,
  type MovePreview,
  type MoveView,
  type StartedMove,
} from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STAND_IN_PATH } from "../integrations/signIn/standIn.ts";
import { asOwner } from "../test/signIn.ts";
import { boardsServer, stopServers, type BoardsServer } from "../test/boards.ts";
import { TEST_SIGN_IN } from "../test/harness.ts";
import type { IntegrationOverrides } from "../integrations/index.ts";

// Moving a board between a computer and Cortex (ADR 0037), with both servers running for real and the owner's browser
// in between.

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

const quiet = () => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
};

beforeEach(quiet);
afterEach(async () => {
  await stopServers();
  vi.restoreAllMocks();
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function computer(overrides: IntegrationOverrides = {}): Promise<BoardsServer> {
  return boardsServer({ port: await freePort() }, overrides);
}

async function cortex(): Promise<BoardsServer> {
  return boardsServer({ role: "cortex", signIn: TEST_SIGN_IN, port: await freePort() });
}

/** The owner's browser on Cortex: it keeps its cookie and follows nothing by itself. */
async function ownerBrowser(server: BoardsServer) {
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
async function allow(browser: Awaited<ReturnType<typeof ownerBrowser>>, allowUrl: string, pick?: string) {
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

async function seed(server: BoardsServer) {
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

describe("moving a board to Cortex", () => {
  it("copies it whole, approves its tasks, and archives the board here", async () => {
    const [home, cloud] = await Promise.all([computer(), cortex()]);
    const { task, image } = await seed(home);
    const preview = await home.json<MovePreview>(`${LOCAL_MOVES_PATH}/preview?direction=to-cortex`);
    expect(preview.refusals).toEqual([]);
    expect(preview.counts).toMatchObject({ projects: 3, images: 1 });

    const started = await home.json<StartedMove>(LOCAL_MOVES_PATH, {
      method: "POST",
      json: { cortexUrl: cloud.server.url, direction: "to-cortex", deleteOld: false },
    });
    expect(started.move.stage).toBe("allowing");
    const browser = await ownerBrowser(cloud);
    const { landed } = await allow(browser, started.allowUrl);
    expect(landed.status).toBe(200);
    await home.host.moves.computer!.idle();

    const move = (await home.json<{ move: MoveView }>(`${LOCAL_MOVES_PATH}/current`)).move;
    expect(move.error).toBeNull();
    expect(move.stage).toBe("done");
    expect(move.old).toBe("archived");
    expect(move.newBoard?.url).toMatch(new RegExp(`^${cloud.server.url}/`));

    // Here: archived, saying where it went, and refusing changes.
    const [here] = await home.list();
    expect(here).toMatchObject({ state: "archived", moved: { state: "moved" } });
    const refused = await home.request("/api/projects", { method: "POST", json: { title: "More" } });
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain("moved to");

    // There: a new board with the same tasks, numbers and image, approved by the move.
    const moved = cloud.host.list().find((b) => !cloud.host.first() || b.id !== cloud.host.first()!.id)!;
    // Cortex has a board of that name already, so the new one takes the next free name.
    expect(moved.name).toBe(`${here!.name} 2`);
    expect(move.newBoard?.name).toBe(moved.name);
    const ctx = cloud.host.moving.contextOf(moved.id)!;
    const there = ctx.services.tasks.detail(task.id);
    expect(there).toMatchObject({ title: "Do it", number: task.number, labels: ["ui"] });
    expect(there.gate?.approval?.how).toBe("moved");
    expect(there.gate?.needed).toBe(false);
    expect(there.phases[0]!.steps.map((s) => s.title)).toEqual(["First", "Second"]);
    const project = ctx.services.projects.list().find((p) => p.title === "App")!;
    expect(project).toMatchObject({ repository: "github.com/acme/app", workspaceRoot: null });
    const file = join(cloud.host.moving.attachmentsDirOf(moved.id), task.id, `${image.id}.png`);
    expect(readFileSync(file).equals(PNG)).toBe(true);
    // Sail waits on the new board until the owner starts it.
    expect(ctx.services.sail.status().paused).toBe(true);
  });

  it("refuses while two projects share a repository, and changes nothing", async () => {
    const [home, cloud] = await Promise.all([computer(), cortex()]);
    const ctx = home.server.ctx;
    ctx.services.projects.create({
      title: "One",
      workspaceRoot: mkdtempSync(join(tmpdir(), "a-")),
      repository: "github.com/acme/x",
    });
    ctx.services.projects.create({
      title: "Two",
      workspaceRoot: mkdtempSync(join(tmpdir(), "b-")),
      repository: "github.com/acme/x",
    });
    const preview = await home.json<MovePreview>(`${LOCAL_MOVES_PATH}/preview?direction=to-cortex`);
    expect(preview.refusals.map((r) => r.kind)).toEqual(["shared-repository"]);
    expect(preview.refusals[0]!.items).toEqual(["github.com/acme/x: One, Two"]);
    const res = await home.request(LOCAL_MOVES_PATH, {
      method: "POST",
      json: { cortexUrl: cloud.server.url, direction: "to-cortex" },
    });
    expect(res.status).toBe(409);
    expect((await home.list())[0]!.state).toBe("open");
    expect(cloud.host.list()).toHaveLength(1);
  });

  it("refuses a Cortex it can't reach, saying so", async () => {
    const home = await computer();
    const res = await home.request(LOCAL_MOVES_PATH, {
      method: "POST",
      json: { cortexUrl: `http://127.0.0.1:${await freePort()}`, direction: "to-cortex" },
    });
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("Couldn't reach");
  });

  it("is refused by an agent's request, which sends no Origin", async () => {
    const home = await computer();
    const res = await home.request(LOCAL_MOVES_PATH, {
      method: "POST",
      headers: { origin: "" },
      json: { cortexUrl: "https://cortex.example.com", direction: "to-cortex" },
    });
    expect([403, 409]).toContain(res.status);
  });
});

describe("moving a board from Cortex", () => {
  it("fetches the board the owner picks, lists it here, and archives it there", async () => {
    const [home, cloud] = await Promise.all([computer(), cortex()]);
    const cloudCtx = cloud.server.ctx;
    const task = asOwner(() => {
      const project = cloudCtx.services.projects.create({ title: "App", repository: "github.com/acme/app" });
      return cloudCtx.services.tasks.create({ projectId: project.id, title: "From the cloud", labels: ["api"] });
    });
    // A board here already has the repository's folder, which the moved project takes.
    const folder = mkdtempSync(join(tmpdir(), `${BRAND.id}-move-folder-`));
    home.server.ctx.services.projects.create({
      title: "Local app",
      workspaceRoot: folder,
      repository: "github.com/acme/app",
    });

    const started = await home.json<StartedMove>(LOCAL_MOVES_PATH, {
      method: "POST",
      json: { cortexUrl: cloud.server.url, direction: "from-cortex", deleteOld: false },
    });
    const browser = await ownerBrowser(cloud);
    await allow(browser, started.allowUrl, cloud.host.defaultId());
    await home.host.moves.computer!.idle();

    const move = (await home.json<{ move: MoveView }>(`${LOCAL_MOVES_PATH}/current`)).move;
    expect(move.error).toBeNull();
    expect(move.stage).toBe("done");
    const boards = await home.list();
    expect(boards).toHaveLength(2);
    const arrived = boards.find((b) => b.id !== home.host.defaultId())!;
    const ctx = home.host.moving.contextOf(arrived.id)!;
    expect(ctx.services.tasks.detail(task.id)).toMatchObject({ title: "From the cloud", labels: ["api"] });
    expect(ctx.services.projects.list().find((p) => p.title === "App")?.workspaceRoot).toBe(folder);
    expect(ctx.services.sail.status().paused).toBe(true);
    const left = cloud.host.list()[0]!;
    expect(left).toMatchObject({ state: "archived", moved: { state: "moved" } });
  });
});

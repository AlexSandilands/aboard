import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BOARDS_PATH,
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
import type { RunGit } from "../integrations/backup.ts";
import type { IntegrationOverrides } from "../integrations/index.ts";
import { dumpBoard } from "../services/backup/dump.ts";
import type { BoardDump, BackupRow } from "@repo/contracts";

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

type MovingContext = NonNullable<ReturnType<BoardsServer["host"]["moving"]["contextOf"]>>;

/** A bit of everything a board carries beside its tasks: reviews, templates, automations, trash, usage, relations. */
function fill(ctx: MovingContext, projectId: string, taskId: string) {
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

/** A board's dump without what a move changes on purpose: settings, folders, machines and approvals. */
function comparable(dump: BoardDump) {
  const without = (row: BackupRow, keys: string[]) =>
    Object.fromEntries(Object.entries(row).filter(([k]) => !keys.includes(k)));
  const { manifest: _m, settings: _s, ...rest } = dump;
  return {
    ...rest,
    projects: dump.projects.map((row) => without(row, ["workspace_root", "workspace_key", "run_on"])),
    tasks: dump.tasks.map((bundle) => ({
      ...bundle,
      task: without(bundle.task, ["run_on", "origin_json", "approval_json"]),
    })),
  };
}

/** An agent's tool call over MCP; a refusal starts with "! ". */
async function mcpTool(s: BoardsServer, name: string, args: Record<string, unknown>): Promise<string> {
  const res = await fetch(`${s.server.url}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const { result } = (await res.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
  return `${result.isError ? "! " : ""}${result.content.map((part) => part.text).join("\n")}`;
}

describe("moving a board to Cortex", () => {
  it("copies it whole, approves its tasks, and archives the board here", async () => {
    const [home, cloud] = await Promise.all([computer(), cortex()]);
    const { task, image } = await seed(home);
    const preview = await home.json<MovePreview>(`${LOCAL_MOVES_PATH}/preview?direction=to-cortex`);
    expect(preview.refusals).toEqual([]);
    expect(preview.counts).toMatchObject({ projects: 3, images: 1 });
    // The General project is named by `general`, not by id, so it isn't listed.
    expect(preview.withoutRepository.map((p) => p.title)).toEqual(["Notes"]);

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

    // An agent still connected here is told where the board went, and nothing it asks changes this copy.
    const agent = await mcpTool(home, "add_note", { task: `#${task.number}`, text: "Still here?" });
    expect(agent).toMatch(/^! CONFLICT: The board ".+" moved to http:\/\/127\.0\.0\.1:\d+\/b\/[a-z0-9]+\/ on /);
    expect(await mcpTool(home, "get_task", { task: `#${task.number}` })).toContain("Do it");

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

    // New local board: an empty board here, which runs beside the archived one.
    const fresh = await home.add("Fresh");
    expect(fresh.state).toBe("open");
    const made = await home.request(`/b/${fresh.id}/api/projects`, { method: "POST", json: { title: "New" } });
    expect(made.status).toBe(201);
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

  it("refuses two clones of one repository whose address only their folders' origin gives, before anything changes", async () => {
    const one = mkdtempSync(join(tmpdir(), "a-"));
    const two = mkdtempSync(join(tmpdir(), "b-"));
    const runGit: RunGit = async (args, cwd) =>
      args.join(" ") === "remote get-url origin" && (cwd === one || cwd === two)
        ? { code: 0, stdout: "git@github.com:acme/x.git\n", stderr: "" }
        : { code: 1, stdout: "", stderr: "not a repository" };
    const [home, cloud] = await Promise.all([computer({ runGit }), cortex()]);
    const ctx = home.server.ctx;
    ctx.services.projects.create({ title: "One", workspaceRoot: one });
    ctx.services.projects.create({ title: "Two", workspaceRoot: two });
    const preview = await home.json<MovePreview>(`${LOCAL_MOVES_PATH}/preview?direction=to-cortex`);
    expect(preview.refusals.map((r) => r.kind)).toEqual(["shared-repository"]);
    expect(preview.refusals[0]!.items).toEqual(["github.com/acme/x: One, Two"]);
    const res = await home.request(LOCAL_MOVES_PATH, {
      method: "POST",
      json: { cortexUrl: cloud.server.url, direction: "to-cortex", deleteOld: false },
    });
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("share one");
    await unchanged(home, cloud);
  });

  /** Nothing on either side changed: the board here is open and alone, Cortex has its own board only. */
  async function unchanged(home: BoardsServer, cloud: BoardsServer) {
    const boards = await home.list();
    expect(boards.map((b) => [b.state, b.moved ?? null])).toEqual([["open", null]]);
    expect(cloud.host.list()).toHaveLength(1);
    expect(cloud.host.list()[0]!.state).toBe("open");
    expect((await home.json<{ move: MoveView | null }>(`${LOCAL_MOVES_PATH}/current`)).move).toBeNull();
  }

  it("refuses while an agent works on a task, naming it", async () => {
    const [home, cloud] = await Promise.all([computer(), cortex()]);
    const { task } = await seed(home);
    home.server.ctx.services.links.add(
      task.id,
      { agentSession: { harness: "claude-code", sessionId: "6f1c2a52-8a43-4d0e-9a35-0d4b5e2f7c11", cwd: "/work" } },
      "claude-code",
    );
    const preview = await home.json<MovePreview>(`${LOCAL_MOVES_PATH}/preview?direction=to-cortex`);
    expect(preview.refusals.map((r) => r.kind)).toEqual(["running"]);
    expect(preview.refusals[0]!.items).toEqual([`#${task.number} Do it: an agent session`]);
    const res = await home.request(LOCAL_MOVES_PATH, {
      method: "POST",
      json: { cortexUrl: cloud.server.url, direction: "to-cortex" },
    });
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("Do it");
    await unchanged(home, cloud);
  });

  it("refuses while a machine holds a task, naming the machine", async () => {
    const [home, cloud] = await Promise.all([computer(), cortex()]);
    const { task } = await seed(home);
    const ctx = home.host.moving.contextOf(home.host.defaultId())!;
    const machine = ctx.services.fleet.add({
      instanceId: "i-1",
      name: "engine",
      routes: [{ kind: "direct", url: "http://100.64.0.1:4318" }],
    });
    ctx.db
      .prepare("INSERT INTO task_holds (task_id, machine_id, held_at, after_log_id) VALUES (?, ?, ?, 0)")
      .run(task.id, machine.id, new Date().toISOString());
    const preview = await home.json<MovePreview>(`${LOCAL_MOVES_PATH}/preview?direction=to-cortex`);
    expect(preview.refusals.map((r) => r.kind)).toEqual(["held"]);
    expect(preview.refusals[0]!.items).toEqual([`#${task.number} Do it: held by engine`]);
    const res = await home.request(LOCAL_MOVES_PATH, {
      method: "POST",
      json: { cortexUrl: cloud.server.url, direction: "to-cortex" },
    });
    expect(res.status).toBe(409);
    await unchanged(home, cloud);
  });

  it("refuses a Cortex that moves boards an older way, saying which side to update", async () => {
    const cloud = await cortex();
    const older: typeof fetch = async (input, init) => {
      const res = await fetch(input, init);
      if (!res.url.endsWith("/moves/hello")) return res;
      const hello = (await res.json()) as Record<string, unknown>;
      return Response.json({ ...hello, protocol: 0 });
    };
    const home = await computer({ moveFetch: older });
    await seed(home);
    const res = await home.request(LOCAL_MOVES_PATH, {
      method: "POST",
      json: { cortexUrl: cloud.server.url, direction: "to-cortex" },
    });
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("Update Cortex");
    await unchanged(home, cloud);
  });

  it("stops, changing nothing, when the last backup fails", async () => {
    const [home, cloud] = await Promise.all([computer(), cortex()]);
    await seed(home);
    // A file where the backup's folder should be: git can't make a repository there.
    const notAFolder = join(mkdtempSync(join(tmpdir(), `${BRAND.id}-move-backup-`)), "file");
    writeFileSync(notAFolder, "x");
    home.server.ctx.services.settings.update({ backupEnabled: true, backupDir: notAFolder });
    await startToCortex(home, cloud);
    const move = await current(home);
    expect(move.stage).toBe("failed");
    expect(move.error).toContain("The last backup failed");
    expect((await home.list())[0]).toMatchObject({ state: "open" });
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
    // Not through the harness, which sends the Origin a page would.
    const res = await fetch(`${home.server.url}${LOCAL_MOVES_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cortexUrl: "https://cortex.example.com", direction: "to-cortex" }),
    });
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("Only the user moves a board");
    expect((await home.list())[0]!.state).toBe("open");
  });
});

/** The computer's way out to Cortex, which a test can cut, spoil or listen to. */
function lineOut() {
  const state = {
    cut: false,
    spoilImages: false,
    /** Lets the commit through, then loses Cortex's answer to it. */
    loseCommitAnswer: false,
    /** Runs once, before the first part or image is copied either way. */
    onCopy: null as (() => Promise<unknown>) | null,
    /** Runs once, before the commit is sent. */
    onCommit: null as (() => Promise<unknown>) | null,
    /** Runs once, before the owner's yes is traded for a key. */
    onTrade: null as (() => Promise<unknown>) | null,
    trades: [] as string[],
  };
  const through: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
    if (state.cut && /\/moves\/[a-z0-9]+\//.test(url)) throw new TypeError("fetch failed");
    if (url.endsWith("/auth/move/key") && typeof init?.body === "string") state.trades.push(init.body);
    const hook = /\/moves\/[a-z0-9]+\/(parts|images)\//.test(url)
      ? "onCopy"
      : /\/moves\/[a-z0-9]+\/commit$/.test(url)
        ? "onCommit"
        : url.endsWith("/auth/move/key")
          ? "onTrade"
          : null;
    const run = hook ? state[hook] : null;
    if (hook && run) {
      state[hook] = null;
      await run();
    }
    if (state.loseCommitAnswer && url.endsWith("/commit")) {
      await fetch(input, init);
      state.loseCommitAnswer = false;
      state.cut = true;
      throw new TypeError("fetch failed");
    }
    if (state.spoilImages && url.includes("/images/") && init?.method === "PUT" && init.body) {
      const bytes = Buffer.from(init.body as Uint8Array);
      bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 0xff;
      return fetch(input, { ...init, body: bytes });
    }
    return fetch(input, init);
  };
  return { state, fetch: through };
}

async function current(home: BoardsServer): Promise<MoveView> {
  return (await home.json<{ move: MoveView }>(`${LOCAL_MOVES_PATH}/current`)).move;
}

async function startToCortex(home: BoardsServer, cloud: BoardsServer) {
  const started = await home.json<StartedMove>(LOCAL_MOVES_PATH, {
    method: "POST",
    json: { cortexUrl: cloud.server.url, direction: "to-cortex", deleteOld: false },
  });
  await allow(await ownerBrowser(cloud), started.allowUrl);
  await home.host.moves.computer!.idle();
  return started;
}

describe("turning a moved board back on", () => {
  it("runs it again, writable, with Sail paused", async () => {
    const [home, cloud] = await Promise.all([computer(), cortex()]);
    await seed(home);
    await startToCortex(home, cloud);
    const id = home.host.defaultId();
    expect((await home.list())[0]).toMatchObject({ state: "archived", moved: { state: "moved" } });
    expect((await home.request(`${BOARDS_PATH}/${id}/restore`, { method: "POST" })).status).toBe(200);
    const [board] = await home.list();
    expect(board).toMatchObject({ state: "open" });
    expect(board!.moved ?? null).toBeNull();
    const ctx = home.host.moving.contextOf(id)!;
    expect(ctx.services.sail.status().paused).toBe(true);
    expect((await home.request("/api/projects", { method: "POST", json: { title: "More" } })).status).toBe(201);
  });
});

describe("deleting the old board", () => {
  it("deletes the board here and its images only once Cortex has the new one, leaving an empty board", async () => {
    const [home, cloud] = await Promise.all([computer(), cortex()]);
    const { task, image } = await seed(home);
    const oldId = home.host.defaultId();
    const file = join(home.host.moving.attachmentsDirOf(oldId), task.id, `${image.id}.png`);
    const started = await home.json<StartedMove>(LOCAL_MOVES_PATH, {
      method: "POST",
      json: { cortexUrl: cloud.server.url, direction: "to-cortex", deleteOld: true },
    });
    await allow(await ownerBrowser(cloud), started.allowUrl);
    await home.host.moves.computer!.idle();
    const move = await current(home);
    expect(move).toMatchObject({ stage: "done", old: "deleted", error: null });
    expect(move.madeBoard).not.toBeNull();
    const boards = await home.list();
    expect(boards.map((b) => [b.state, b.id === oldId])).toEqual([["open", false]]);
    expect(existsSync(file)).toBe(false);
    expect(home.host.moving.contextOf(boards[0]!.id)!.services.tasks.summaries()).toEqual([]);
    const moved = cloud.host.list().find((b) => b.id !== cloud.host.defaultId())!;
    expect(cloud.host.moving.contextOf(moved.id)!.services.tasks.detail(task.id).title).toBe("Do it");
  });

  it("deletes the board on Cortex once this computer has it", async () => {
    const [home, cloud] = await Promise.all([computer(), cortex()]);
    const cloudCtx = cloud.server.ctx;
    const task = asOwner(() => {
      const project = cloudCtx.services.projects.create({ title: "App", repository: "github.com/acme/app" });
      return cloudCtx.services.tasks.create({ projectId: project.id, title: "From the cloud" });
    });
    const gone = cloud.host.defaultId();
    const started = await home.json<StartedMove>(LOCAL_MOVES_PATH, {
      method: "POST",
      json: { cortexUrl: cloud.server.url, direction: "from-cortex", deleteOld: true },
    });
    await allow(await ownerBrowser(cloud), started.allowUrl, gone);
    await home.host.moves.computer!.idle();
    expect(await current(home)).toMatchObject({ stage: "done", old: "deleted", error: null });
    // Cortex keeps a board to open: an empty one in place of its last.
    expect(cloud.host.list().map((b) => [b.state, b.id === gone])).toEqual([["open", false]]);
    const arrived = (await home.list()).find((b) => b.id !== home.host.defaultId())!;
    expect(home.host.moving.contextOf(arrived.id)!.services.tasks.detail(task.id).title).toBe("From the cloud");
  });
});

describe("a move that is interrupted", () => {
  it("waits through a dropped connection, with the board here off, then carries on", async () => {
    const cloud = await cortex();
    const out = lineOut();
    const home = await computer({ moveFetch: out.fetch });
    await seed(home);
    out.state.cut = true;
    const started = await startToCortex(home, cloud);
    const waiting = await current(home);
    expect(waiting.stage).toBe("waiting");
    expect(waiting.error).toContain("Trying again");
    // Off here, not on Cortex yet: never both.
    expect((await home.list())[0]).toMatchObject({ state: "archived", moved: { state: "moving" } });
    expect(cloud.host.list()).toHaveLength(1);

    out.state.cut = false;
    await home.request(`${LOCAL_MOVES_PATH}/${started.move.id}/retry`, { method: "POST" });
    await home.host.moves.computer!.idle();
    expect(await current(home)).toMatchObject({ stage: "done", error: null });
    expect(cloud.host.list()).toHaveLength(2);
  });

  it("carries on after the computer restarts", async () => {
    const cloud = await cortex();
    const out = lineOut();
    let home = await computer({ moveFetch: out.fetch });
    await seed(home);
    out.state.cut = true;
    await startToCortex(home, cloud);
    expect((await current(home)).stage).toBe("waiting");

    out.state.cut = false;
    home = await home.restart({ moveFetch: out.fetch });
    await home.host.moves.computer!.idle();
    expect(await current(home)).toMatchObject({ stage: "done", error: null });
    expect((await home.list())[0]).toMatchObject({ state: "archived", moved: { state: "moved" } });
    expect(cloud.host.list()).toHaveLength(2);
  });

  it("carries on after Cortex restarts", async () => {
    let cloud = await cortex();
    const out = lineOut();
    const home = await computer({ moveFetch: out.fetch });
    await seed(home);
    out.state.cut = true;
    const started = await startToCortex(home, cloud);
    cloud = await cloud.restart();
    out.state.cut = false;
    await home.request(`${LOCAL_MOVES_PATH}/${started.move.id}/retry`, { method: "POST" });
    await home.host.moves.computer!.idle();
    expect(await current(home)).toMatchObject({ stage: "done", error: null });
    expect(cloud.host.list()).toHaveLength(2);
  });

  it("refuses the owner's yes a second time", async () => {
    const cloud = await cortex();
    const out = lineOut();
    const home = await computer({ moveFetch: out.fetch });
    await seed(home);
    await startToCortex(home, cloud);
    expect((await current(home)).stage).toBe("done");
    expect(out.state.trades).toHaveLength(1);
    const again = await fetch(`${cloud.server.url}/auth/move/key`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: out.state.trades[0]!,
    });
    expect(again.status).toBe(400);
  });

  it("starts one move for a double click", async () => {
    const [home, cloud] = await Promise.all([computer(), cortex()]);
    await seed(home);
    const start = () =>
      home.request(LOCAL_MOVES_PATH, {
        method: "POST",
        json: { cortexUrl: cloud.server.url, direction: "to-cortex" },
      });
    const [first, second] = await Promise.all([start(), start()]);
    expect([first.status, second.status]).toEqual([201, 201]);
    const [one, two] = [(await first.json()) as StartedMove, (await second.json()) as StartedMove];
    // The second asks again in place of the first, whose question can no longer be answered.
    const browser = await ownerBrowser(cloud);
    expect((await allow(browser, one.allowUrl)).landed.status).toBe(400);
    expect((await allow(browser, two.allowUrl)).landed.status).toBe(200);
    await home.host.moves.computer!.idle();
    expect((await current(home)).stage).toBe("done");
    expect(cloud.host.list()).toHaveLength(2);
  });

  it("turns the board here back on when an image arrives damaged, as a full disk would leave it", async () => {
    const cloud = await cortex();
    const out = lineOut();
    const home = await computer({ moveFetch: out.fetch });
    await seed(home);
    out.state.spoilImages = true;
    await startToCortex(home, cloud);
    const move = await current(home);
    expect(move.stage).toBe("failed");
    expect(move.error).toContain("damaged");
    expect((await home.list())[0]).toMatchObject({ state: "open" });
    expect((await home.list())[0]!.moved ?? null).toBeNull();
    expect(cloud.host.list()).toHaveLength(1);
    // Nothing of it is left on either side, and it can be started again.
    expect(existsSync(join(cloud.config.homeDir, "moves", move.id))).toBe(false);
    out.state.spoilImages = false;
    await home.request(`${LOCAL_MOVES_PATH}/${move.id}/dismiss`, { method: "POST" });
    await startToCortex(home, cloud);
    expect((await current(home)).stage).toBe("done");
  });

  it("ends the move when the owner turns the board back on in the middle, so Cortex never lists it", async () => {
    const cloud = await cortex();
    const out = lineOut();
    const home = await computer({ moveFetch: out.fetch });
    await seed(home);
    out.state.cut = true;
    const started = await startToCortex(home, cloud);
    expect((await current(home)).stage).toBe("waiting");
    const id = home.host.defaultId();
    expect((await home.request(`${BOARDS_PATH}/${id}/restore`, { method: "POST" })).status).toBe(200);
    await home.host.moves.computer!.idle();
    out.state.cut = false;
    await home.request(`${LOCAL_MOVES_PATH}/${started.move.id}/retry`, { method: "POST" });
    await home.host.moves.computer!.idle();
    const ended = await current(home);
    expect([ended.stage, ended.error]).toEqual(["failed", "You turned the board back on here"]);

    expect((await home.list())[0]).toMatchObject({ state: "open" });
    expect(cloud.host.list()).toHaveLength(1);
  });

  it("settles on the new board when Cortex's answer to the commit is lost", async () => {
    const cloud = await cortex();
    const out = lineOut();
    const home = await computer({ moveFetch: out.fetch });
    await seed(home);
    out.state.loseCommitAnswer = true;
    const started = await startToCortex(home, cloud);
    // Cortex has it; the computer doesn't know yet, and keeps its board off meanwhile.
    expect((await current(home)).stage).toBe("waiting");
    expect(cloud.host.list().filter((b) => b.state === "open")).toHaveLength(2);
    expect((await home.list())[0]).toMatchObject({ state: "archived", moved: { state: "moving" } });
    out.state.cut = false;
    await home.request(`${LOCAL_MOVES_PATH}/${started.move.id}/retry`, { method: "POST" });
    await home.host.moves.computer!.idle();
    expect(await current(home)).toMatchObject({ stage: "done", error: null });
    expect((await home.list())[0]).toMatchObject({ state: "archived", moved: { state: "moved" } });
    expect(cloud.host.list().filter((b) => b.state === "open")).toHaveLength(2);
  });

  it("keeps the board here off after a lost commit answer, as Cortex may have listed its copy", async () => {
    const cloud = await cortex();
    const out = lineOut();
    const home = await computer({ moveFetch: out.fetch });
    await seed(home);
    out.state.loseCommitAnswer = true;
    const started = await startToCortex(home, cloud);
    expect((await current(home)).stage).toBe("waiting");
    const refused = await home.request(`${BOARDS_PATH}/${home.host.defaultId()}/restore`, { method: "POST" });
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain("Wait for the move to end");
    expect((await home.list())[0]).toMatchObject({ state: "archived", moved: { state: "moving" } });
    out.state.cut = false;
    await home.request(`${LOCAL_MOVES_PATH}/${started.move.id}/retry`, { method: "POST" });
    await home.host.moves.computer!.idle();
    expect(await current(home)).toMatchObject({ stage: "done", error: null });
    expect((await home.list())[0]).toMatchObject({ state: "archived", moved: { state: "moved" } });
  });

  it("settles on the new board here when the answer to a commit on Cortex is lost", async () => {
    const cloud = await cortex();
    const out = lineOut();
    const home = await computer({ moveFetch: out.fetch });
    asOwner(() => cloud.server.ctx.services.projects.create({ title: "App", repository: "github.com/acme/app" }));
    out.state.loseCommitAnswer = true;
    const started = await home.json<StartedMove>(LOCAL_MOVES_PATH, {
      method: "POST",
      json: { cortexUrl: cloud.server.url, direction: "from-cortex", deleteOld: false },
    });
    await allow(await ownerBrowser(cloud), started.allowUrl, cloud.host.defaultId());
    await home.host.moves.computer!.idle();
    expect((await current(home)).stage).toBe("waiting");
    // Cortex let its board go; the one built here isn't listed until the computer hears so.
    expect(cloud.host.list()[0]).toMatchObject({ state: "archived", moved: { state: "moved" } });
    expect(await home.list()).toHaveLength(1);
    out.state.cut = false;
    await home.request(`${LOCAL_MOVES_PATH}/${started.move.id}/retry`, { method: "POST" });
    await home.host.moves.computer!.idle();
    expect(await current(home)).toMatchObject({ stage: "done", error: null });
    expect((await home.list()).filter((b) => b.state === "open")).toHaveLength(2);
  });

  it("clears what a move it no longer knows left behind, when it starts", async () => {
    let home = await computer();
    const stray = join(home.config.homeDir, "moves", "abcdefghij012345");
    mkdirSync(stray, { recursive: true });
    writeFileSync(join(stray, "part-0"), "x");
    home = await home.restart();
    expect(existsSync(stray)).toBe(false);
  });

  it("stops at the next part when the owner cancels while it copies, and deletes nothing", async () => {
    const cloud = await cortex();
    const out = lineOut();
    const home = await computer({ moveFetch: out.fetch });
    await seed(home);
    let cancelled: MoveView | null = null;
    out.state.onCopy = async () => {
      const { id } = await current(home);
      cancelled = await home.json<MoveView>(`${LOCAL_MOVES_PATH}/${id}/cancel`, { method: "POST" });
    };
    const started = await home.json<StartedMove>(LOCAL_MOVES_PATH, {
      method: "POST",
      json: { cortexUrl: cloud.server.url, direction: "to-cortex", deleteOld: true },
    });
    await allow(await ownerBrowser(cloud), started.allowUrl);
    await home.host.moves.computer!.idle();
    // The request comes back at once; the move stops where it is.
    expect(cancelled!.stage).toBe("copying");
    const move = await current(home);
    expect([move.stage, move.error, move.archivedHere]).toEqual(["cancelled", null, false]);
    expect((await home.list()).map((b) => [b.state, b.moved ?? null])).toEqual([["open", null]]);
    expect(cloud.host.list()).toHaveLength(1);
    const parts = join(cloud.config.homeDir, "moves");
    expect(existsSync(parts) ? readdirSync(parts) : []).toEqual([]);
  });

  it("stops while it fetches from Cortex when the owner cancels, and Cortex's board runs again", async () => {
    const cloud = await cortex();
    const out = lineOut();
    const home = await computer({ moveFetch: out.fetch });
    asOwner(() => cloud.server.ctx.services.projects.create({ title: "App", repository: "github.com/acme/app" }));
    out.state.onCopy = async () => {
      const { id } = await current(home);
      await home.request(`${LOCAL_MOVES_PATH}/${id}/cancel`, { method: "POST" });
    };
    const started = await home.json<StartedMove>(LOCAL_MOVES_PATH, {
      method: "POST",
      json: { cortexUrl: cloud.server.url, direction: "from-cortex", deleteOld: true },
    });
    await allow(await ownerBrowser(cloud), started.allowUrl, cloud.host.defaultId());
    await home.host.moves.computer!.idle();
    expect((await current(home)).stage).toBe("cancelled");
    expect(cloud.host.list().map((b) => [b.state, b.moved ?? null])).toEqual([["open", null]]);
    expect(await home.list()).toHaveLength(1);
  });

  it("ends the move when the owner turns the board back on while it copies, so only one copy runs", async () => {
    const cloud = await cortex();
    const out = lineOut();
    const home = await computer({ moveFetch: out.fetch });
    await seed(home);
    out.state.onCopy = () => home.request(`${BOARDS_PATH}/${home.host.defaultId()}/restore`, { method: "POST" });
    await startToCortex(home, cloud);
    const ended = await current(home);
    expect([ended.stage, ended.error]).toEqual(["failed", "You turned the board back on here"]);
    expect((await home.list())[0]).toMatchObject({ state: "open" });
    expect(cloud.host.list()).toHaveLength(1);
  });

  it("refuses to delete the board while it is being moved, so a copy is always left", async () => {
    const cloud = await cortex();
    const out = lineOut();
    const home = await computer({ moveFetch: out.fetch });
    await seed(home);
    const leaving = home.host.defaultId();
    const name = (await home.list())[0]!.name;
    let refused: Response | null = null;
    out.state.onCopy = async () => {
      refused = await home.request(`${BOARDS_PATH}/${leaving}`, { method: "DELETE", json: { name } });
    };
    await startToCortex(home, cloud);
    expect(refused!.status).toBe(409);
    expect(await refused!.text()).toContain("is being moved");
    expect(await current(home)).toMatchObject({ stage: "done", error: null });
    expect((await home.list()).find((b) => b.id === leaving)).toMatchObject({ moved: { state: "moved" } });
  });

  it("refuses to delete Cortex's board while it is being moved away", async () => {
    const cloud = await cortex();
    const out = lineOut();
    const home = await computer({ moveFetch: out.fetch });
    asOwner(() => cloud.server.ctx.services.projects.create({ title: "App", repository: "github.com/acme/app" }));
    const leaving = cloud.host.defaultId();
    // Another board runs there, so only the move stands in the way of deleting this one.
    await cloud.host.create({ name: "Other", color: 120 }, leaving);
    let refused: Response | null = null;
    out.state.onCopy = async () => {
      refused = await cloud.host.delete(leaving, cloud.host.list()[0]!.name).then(
        () => null,
        (error: unknown) => new Response(String(error), { status: 409 }),
      );
    };
    const started = await home.json<StartedMove>(LOCAL_MOVES_PATH, {
      method: "POST",
      json: { cortexUrl: cloud.server.url, direction: "from-cortex", deleteOld: false },
    });
    await allow(await ownerBrowser(cloud), started.allowUrl, leaving);
    await home.host.moves.computer!.idle();
    expect(refused).not.toBeNull();
    expect(await refused!.text()).toContain("is being moved");
    expect(await current(home)).toMatchObject({ stage: "done", error: null });
  });

  it("refuses to turn the board back on while Cortex commits it", async () => {
    const cloud = await cortex();
    const out = lineOut();
    const home = await computer({ moveFetch: out.fetch });
    await seed(home);
    let refused: Response | null = null;
    out.state.onCommit = async () => {
      refused = await home.request(`${BOARDS_PATH}/${home.host.defaultId()}/restore`, { method: "POST" });
    };
    await startToCortex(home, cloud);
    expect(refused!.status).toBe(409);
    expect(await refused!.text()).toContain("Wait for the move to end");
    expect(await current(home)).toMatchObject({ stage: "done", error: null });
    expect((await home.list())[0]).toMatchObject({ state: "archived", moved: { state: "moved" } });
  });

  it("turns Cortex's board back on when its export fails after archiving it, and can carry on", async () => {
    const cloud = await cortex();
    const out = lineOut();
    const home = await computer({ moveFetch: out.fetch });
    asOwner(() => cloud.server.ctx.services.projects.create({ title: "App", repository: "github.com/acme/app" }));
    const leaving = cloud.host.defaultId();
    const real = cloud.host.moving.attachmentsDirOf.bind(cloud.host.moving);
    let fails = 1;
    vi.spyOn(cloud.host.moving, "attachmentsDirOf").mockImplementation((id) => {
      // Fails once the board is archived for the move, as a full disk would.
      if (fails > 0 && cloud.host.store.boards.get(id)?.moved?.state === "moving") {
        fails -= 1;
        throw new Error("no space left on device");
      }
      return real(id);
    });
    const started = await home.json<StartedMove>(LOCAL_MOVES_PATH, {
      method: "POST",
      json: { cortexUrl: cloud.server.url, direction: "from-cortex", deleteOld: false },
    });
    await allow(await ownerBrowser(cloud), started.allowUrl, leaving);
    await home.host.moves.computer!.idle();
    expect((await current(home)).stage).toBe("waiting");
    // Not left read-only for good: it runs again until the move is tried again.
    expect(cloud.host.list().map((b) => [b.state, b.moved ?? null])).toEqual([["open", null]]);
    await home.request(`${LOCAL_MOVES_PATH}/${started.move.id}/retry`, { method: "POST" });
    await home.host.moves.computer!.idle();
    expect(await current(home)).toMatchObject({ stage: "done", error: null });
    expect(cloud.host.list()[0]).toMatchObject({ state: "archived", moved: { state: "moved" } });
  });

  it("ends the move before Cortex lets go when the copy here can't be opened", async () => {
    const [home, cloud] = await Promise.all([computer(), cortex()]);
    asOwner(() => cloud.server.ctx.services.projects.create({ title: "App", repository: "github.com/acme/app" }));
    vi.spyOn(home.host.moving, "checkStaged").mockImplementationOnce(() => {
      throw new Error("The new board couldn't be opened: broken");
    });
    const started = await home.json<StartedMove>(LOCAL_MOVES_PATH, {
      method: "POST",
      json: { cortexUrl: cloud.server.url, direction: "from-cortex", deleteOld: true },
    });
    await allow(await ownerBrowser(cloud), started.allowUrl, cloud.host.defaultId());
    await home.host.moves.computer!.idle();
    const move = await current(home);
    expect(move.stage).toBe("failed");
    expect(move.error).toContain("couldn't be opened");
    // Cortex kept its board, which runs again; nothing was deleted.
    expect(cloud.host.list().map((b) => [b.state, b.moved ?? null])).toEqual([["open", null]]);
    expect(await home.list()).toHaveLength(1);
  });

  it("keeps the copy here, and tries again, when it can't be listed after Cortex let its board go", async () => {
    const [home, cloud] = await Promise.all([computer(), cortex()]);
    asOwner(() => cloud.server.ctx.services.projects.create({ title: "App", repository: "github.com/acme/app" }));
    let staged: string | null = null;
    vi.spyOn(home.host.moving, "listStaged").mockImplementationOnce((id) => {
      staged = id;
      return Promise.reject(new Error("The new board couldn't be opened: busy"));
    });
    const started = await home.json<StartedMove>(LOCAL_MOVES_PATH, {
      method: "POST",
      json: { cortexUrl: cloud.server.url, direction: "from-cortex", deleteOld: true },
    });
    await allow(await ownerBrowser(cloud), started.allowUrl, cloud.host.defaultId());
    await home.host.moves.computer!.idle();
    const waiting = await current(home);
    expect(waiting.stage).toBe("waiting");
    expect(waiting.error).toContain("couldn't be opened here");
    // The only copy is kept while it waits.
    expect(home.host.store.moves.get(started.move.id)!.newBoardId).toBe(staged);
    await home.request(`${LOCAL_MOVES_PATH}/${started.move.id}/retry`, { method: "POST" });
    await home.host.moves.computer!.idle();
    expect(await current(home)).toMatchObject({ stage: "done", error: null });
    expect((await home.list()).filter((b) => b.state === "open")).toHaveLength(2);
  });

  it("refuses a yes that comes after the ten minutes, and a new move replaces an old question", async () => {
    const [home, cloud] = await Promise.all([computer(), cortex()]);
    await seed(home);
    const age = (id: string) => {
      const move = home.host.store.moves.get(id)!;
      const old = new Date(Date.now() - 11 * 60_000).toISOString();
      home.host.store.write(() => home.host.store.moves.put({ ...move, createdAt: old }));
    };
    const ask = () =>
      home.json<StartedMove>(LOCAL_MOVES_PATH, {
        method: "POST",
        json: { cortexUrl: cloud.server.url, direction: "to-cortex", deleteOld: false },
      });
    const late = await ask();
    age(late.move.id);
    const { landed, html } = await allow(await ownerBrowser(cloud), late.allowUrl);
    expect(landed.status).toBe(200);
    expect(html).toContain("ten minutes");
    await home.host.moves.computer!.idle();
    expect(await current(home)).toMatchObject({ stage: "failed" });
    expect((await home.list())[0]).toMatchObject({ state: "open" });

    const stale = await ask();
    age(stale.move.id);
    await ask();
    expect(home.host.store.moves.get(stale.move.id)!.state).toBe("cancelled");
  });

  it("drops a yes whose move was replaced while its key was being fetched", async () => {
    const cloud = await cortex();
    const out = lineOut();
    const home = await computer({ moveFetch: out.fetch });
    await seed(home);
    const ask = () =>
      home.json<StartedMove>(LOCAL_MOVES_PATH, {
        method: "POST",
        json: { cortexUrl: cloud.server.url, direction: "to-cortex", deleteOld: false },
      });
    const first = await ask();
    let second: StartedMove | null = null;
    out.state.onTrade = async () => {
      second = await ask();
    };
    await allow(await ownerBrowser(cloud), first.allowUrl);
    await home.host.moves.computer!.idle();
    expect(home.host.store.moves.get(first.move.id)!.state).toBe("cancelled");
    expect(home.host.store.moves.get(second!.move.id)!.state).toBe("allowing");
    expect((await home.list())[0]).toMatchObject({ state: "open" });
  });

  it("moves a board whose image file is gone, saying so first", async () => {
    const [home, cloud] = await Promise.all([computer(), cortex()]);
    const { task, image } = await seed(home);
    rmSync(join(home.host.moving.attachmentsDirOf(home.host.defaultId()), task.id, `${image.id}.png`));
    const preview = await home.json<MovePreview>(`${LOCAL_MOVES_PATH}/preview?direction=to-cortex`);
    expect(preview).toMatchObject({ counts: { images: 0 }, missingImages: 1 });
    await startToCortex(home, cloud);
    expect((await current(home)).stage).toBe("done");
  });
});

describe("a board moved there and back", () => {
  it("keeps its plans, reviews, labels, templates, automations, trash, usage, numbers and epics", async () => {
    const [home, cloud] = await Promise.all([computer(), cortex()]);
    const { project, task } = await seed(home);
    const original = home.host.defaultId();
    const first = home.host.moving.contextOf(original)!;
    fill(first, project.id, task.id);
    const before = comparable(dumpBoard(first.db));

    const out = await home.json<StartedMove>(LOCAL_MOVES_PATH, {
      method: "POST",
      json: { cortexUrl: cloud.server.url, direction: "to-cortex", deleteOld: false },
    });
    const browser = await ownerBrowser(cloud);
    await allow(browser, out.allowUrl);
    await home.host.moves.computer!.idle();
    expect((await home.json<{ move: MoveView }>(`${LOCAL_MOVES_PATH}/current`)).move.stage).toBe("done");
    const there = cloud.host.list().find((b) => b.id !== cloud.host.defaultId())!;
    const onCortex = cloud.host.moving.contextOf(there.id)!;
    expect(comparable(dumpBoard(onCortex.db))).toEqual(before);

    await home.request(`${LOCAL_MOVES_PATH}/${out.move.id}/dismiss`, { method: "POST" });
    const back = await home.json<StartedMove>(LOCAL_MOVES_PATH, {
      method: "POST",
      json: { cortexUrl: cloud.server.url, direction: "from-cortex", deleteOld: false },
    });
    await allow(browser, back.allowUrl, there.id);
    await home.host.moves.computer!.idle();
    const returned = (await home.json<{ move: MoveView }>(`${LOCAL_MOVES_PATH}/current`)).move;
    expect(returned.error).toBeNull();
    expect(returned.stage).toBe("done");
    const arrived = (await home.list()).find((b) => b.state === "open")!;
    expect(arrived.id).not.toBe(original);
    const again = home.host.moving.contextOf(arrived.id)!;
    expect(comparable(dumpBoard(again.db))).toEqual(before);
    // The folder comes back from the archived board here, which has the same repository.
    expect(again.services.projects.get(project.id).workspaceRoot).toBe(project.workspaceRoot);
  });
});

describe("a folder with no repository moved there and back", () => {
  it("is the folder on the computer's machine on Cortex, and the folder here again", async () => {
    const [home, cloud] = await Promise.all([computer({ moveRunners: () => ["runner-of-home"] }), cortex()]);
    const folder = mkdtempSync(join(tmpdir(), `${BRAND.id}-move-diary-`));
    const diary = home.server.ctx.services.projects.create({ title: "Diary", workspaceRoot: folder });
    const machine = cloud.server.ctx.services.fleet.add({
      instanceId: "runner-of-home",
      name: "home",
      routes: [{ kind: "socket", deviceId: "home" }],
    });

    const out = await home.json<StartedMove>(LOCAL_MOVES_PATH, {
      method: "POST",
      json: { cortexUrl: cloud.server.url, direction: "to-cortex", deleteOld: false },
    });
    const browser = await ownerBrowser(cloud);
    await allow(browser, out.allowUrl);
    await home.host.moves.computer!.idle();
    expect((await home.json<{ move: MoveView }>(`${LOCAL_MOVES_PATH}/current`)).move.error).toBeNull();
    const there = cloud.host.list().find((b) => b.id !== cloud.host.defaultId())!;
    const onCortex = cloud.host.moving.contextOf(there.id)!;
    expect(onCortex.services.projects.get(diary.id)).toMatchObject({
      workspaceRoot: null,
      repository: null,
      onMachine: { machineId: machine.id, folder },
      runOn: machine.id,
    });

    await home.request(`${LOCAL_MOVES_PATH}/${out.move.id}/dismiss`, { method: "POST" });
    const back = await home.json<StartedMove>(LOCAL_MOVES_PATH, {
      method: "POST",
      json: { cortexUrl: cloud.server.url, direction: "from-cortex", deleteOld: false },
    });
    await allow(browser, back.allowUrl, there.id);
    await home.host.moves.computer!.idle();
    expect((await home.json<{ move: MoveView }>(`${LOCAL_MOVES_PATH}/current`)).move.error).toBeNull();
    const arrived = (await home.list()).find((b) => b.state === "open")!;
    const again = home.host.moving.contextOf(arrived.id)!;
    expect(again.services.projects.get(diary.id)).toMatchObject({
      workspaceRoot: folder,
      onMachine: null,
      runOn: null,
    });
  });

  it("keeps no key when none of the computer's runners is one of Cortex's machines", async () => {
    const [home, cloud] = await Promise.all([computer({ moveRunners: () => ["unknown-runner"] }), cortex()]);
    const folder = mkdtempSync(join(tmpdir(), `${BRAND.id}-move-diary-`));
    const diary = home.server.ctx.services.projects.create({ title: "Diary", workspaceRoot: folder });
    const out = await home.json<StartedMove>(LOCAL_MOVES_PATH, {
      method: "POST",
      json: { cortexUrl: cloud.server.url, direction: "to-cortex", deleteOld: false },
    });
    await allow(await ownerBrowser(cloud), out.allowUrl);
    await home.host.moves.computer!.idle();
    const there = cloud.host.list().find((b) => b.id !== cloud.host.defaultId())!;
    expect(cloud.host.moving.contextOf(there.id)!.services.projects.get(diary.id)).toMatchObject({
      repository: null,
      onMachine: null,
    });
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

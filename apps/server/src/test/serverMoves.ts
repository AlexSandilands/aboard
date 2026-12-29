import {
  LOCAL_SERVER_MOVES_PATH,
  type CurrentServerMove,
  type ServerMoveView,
  type StartedServerMove,
} from "@repo/contracts";
import { expect } from "vitest";
import type { IntegrationOverrides } from "../integrations/deps.ts";
import { boardsServer, type BoardsServer } from "./boards.ts";
import { TEST_SIGN_IN } from "./harness.ts";
import { PNG, onFreePort, type ownerBrowser } from "./moves.ts";

// Two real Cortexes and a move of the whole server between them (ADR 0043), for the tests of it.

/** A move's tries and checks, which a real one spaces out over seconds, a few tenths of a second apart. */
export const FAST_MOVES = { retryMs: [100, 200, 400], verifyEveryMs: 200, sendBackEveryMs: 200 };

/** A Cortex that starts again, on the same port and data dir, when a move switches it to the copy. */
export async function cortex(given: IntegrationOverrides = {}): Promise<{
  now: () => BoardsServer;
  /** Once the start again a move asked for is done. */
  restarted: () => Promise<void>;
  /** Stops it and starts it again, as its host does. */
  restart: () => Promise<void>;
}> {
  const overrides: IntegrationOverrides = { serverMoveTiming: FAST_MOVES, ...given };
  let current = await onFreePort((port) => boardsServer({ role: "cortex", signIn: TEST_SIGN_IN, port }, overrides));
  let restarting: Promise<void> = Promise.resolve();
  const hook = (s: BoardsServer) =>
    s.server.onServerMove({
      relaunch: () => {
        restarting = again(s);
      },
    });
  const again = async (s: BoardsServer) => {
    current = await s.restart(overrides);
    hook(current);
  };
  hook(current);
  return { now: () => current, restarted: () => restarting, restart: () => again(current) };
}

export type Browser = Awaited<ReturnType<typeof ownerBrowser>>;

export async function seed(server: BoardsServer) {
  const ctx = server.server.ctx;
  const project = ctx.services.projects.create({ title: "App", repository: "github.com/acme/app" });
  const task = ctx.services.tasks.create({
    projectId: project.id,
    title: "Do it",
    mockupFirst: true,
    plan: { context: "Why", phases: [{ title: "One", steps: [{ title: "First" }] }] },
  });
  ctx.services.attachments.upload({ taskId: task.id, filename: "shot.png", mime: "image/png", bytes: PNG });
  ctx.services.secrets.set("github-token", "a board's secret");
  const second = await server.host.create({ name: "Side", color: 200 });
  const side = server.host.moving.contextOf(second.id)!;
  const other = side.services.projects.create({ title: "Notes" });
  side.services.tasks.create({ projectId: other.id, title: "On the second board", manual: true });
  // A machine that isn't connected now: it comes along, and is listed as not told.
  server.host.store.write(() =>
    server.host.store.machines.put({
      id: "m-engine",
      instanceId: "0b8f1f4e-2d4c-4d6b-9a0e-1f2a3b4c5d6e",
      name: "engine",
      routes: [],
      note: null,
      replacedAt: null,
      createdAt: "2026-12-01T00:00:00.000Z",
      prefix: "E",
      knownAs: server.server.ctx.instanceId,
    }),
  );
  server.host.store.write(() => server.host.store.machines.setColor("m-engine", 300));
  return { task, second };
}

/** Starts a move to `to` and lets the owner allow it there; the browser comes back to the old Cortex. */
export async function startMove(from: Browser, to: Browser, url: string): Promise<ServerMoveView> {
  const { allowUrl } = await from.json<StartedServerMove>(LOCAL_SERVER_MOVES_PATH, {
    method: "POST",
    json: { target: { kind: "address", url } },
  });
  expect(allowUrl).toBeTruthy();
  const question = await to.request(allowUrl!);
  expect(question.status).toBe(200);
  expect(await question.text()).toContain("Move a whole server here?");
  const fields = Object.fromEntries(new URL(allowUrl!).searchParams);
  const answer = await to.request("/auth/server-move", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...fields, decision: "allow" }).toString(),
  });
  expect(answer.status).toBe(303);
  const back = new URL(answer.headers.get("location")!);
  expect(back.pathname).toBe("/api/server-moves/allowed");
  const landed = await from.request(`${back.pathname}${back.search}`);
  expect(landed.status).toBe(200);
  return (await from.json<CurrentServerMove>(`${LOCAL_SERVER_MOVES_PATH}/current`)).move!;
}

/** Waits for the move to reach `stage`, nudging it past the waits a restart of the new Cortex makes. */
export async function until(from: Browser, stage: ServerMoveView["stage"]): Promise<ServerMoveView> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const { move } = await from.json<CurrentServerMove>(`${LOCAL_SERVER_MOVES_PATH}/current`);
    if (move?.stage === stage) return move;
    if (move && ["failed", "cancelled"].includes(move.stage) && stage !== move.stage) {
      throw new Error(`the move ${move.stage}: ${move.error}`);
    }
    if (Date.now() > deadline) throw new Error(`the move is at ${move?.stage}: ${move?.error}`);
    if (move?.stage === "waiting")
      await from.request(`${LOCAL_SERVER_MOVES_PATH}/${move.id}/retry`, { method: "POST" });
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

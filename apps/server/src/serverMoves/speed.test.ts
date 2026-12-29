import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { ServerMoveView } from "@repo/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { boardsServer, stopServers, type BoardsServer } from "../test/boards.ts";
import { TEST_SIGN_IN } from "../test/harness.ts";
import { onFreePort } from "../test/moves.ts";

// How long a move of a real server's size takes, and how long its boards are read-only, over a slow connection
// (docs/features/server-moves.md#how-long-it-takes). It takes minutes, so it only runs when asked to:
// `MEASURE_MOVE=1 pnpm --filter @repo/server test src/serverMoves/speed.test.ts`

const ROUND_TRIP_MS = 130;
const DATABASE_BYTES = 50 * 1024 * 1024;
/** As measured on a real server: 89% of its images are small, 257 MB in all. */
const IMAGES = [
  { count: 2_085, bytes: 50 * 1024 },
  { count: 258, bytes: 590 * 1024 },
];

const start = (moveFetch?: typeof fetch) =>
  onFreePort((port) =>
    boardsServer({ role: "cortex", signIn: TEST_SIGN_IN, port }, moveFetch ? { moveFetch } : undefined),
  );

function fill(server: BoardsServer): void {
  const { ctx } = server.server;
  const project = ctx.services.projects.create({ title: "App" });
  const task = ctx.services.tasks.create({ projectId: project.id, title: "Do it" });
  const { db } = server.host.moving.contextOf(server.host.defaultId())!;
  db.exec("CREATE TABLE filler (bytes BLOB)");
  const insert = db.prepare("INSERT INTO filler VALUES (?)");
  for (let left = DATABASE_BYTES; left > 0; left -= 1024 * 1024) insert.run(randomBytes(1024 * 1024));
  const folder = join(server.host.moving.attachmentsDirOf(server.host.defaultId()), task.id);
  mkdirSync(folder, { recursive: true });
  for (const { count, bytes } of IMAGES) {
    for (let i = 0; i < count; i++) writeFileSync(join(folder, `${randomUUID()}.png`), randomBytes(bytes));
  }
}

afterEach(stopServers);

it.runIf(process.env.MEASURE_MOVE === "1")(
  "measures a move of 2,343 images and 50 MB of databases with 130 ms for each request",
  async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    let requests = 0;
    const old = await start(async (input, init) => {
      requests += 1;
      await sleep(ROUND_TRIP_MS);
      return fetch(input, init);
    });
    fill(old);
    let fresh = await start();
    let restarted = Promise.resolve();
    fresh.server.onServerMove({
      relaunch: () => {
        restarted = fresh.restart().then((next) => void (fresh = next));
      },
    });

    const { sender } = old.host.serverMoves!;
    const began = performance.now();
    const { move, allowUrl } = await sender.start({ kind: "address", url: fresh.server.url }, old.server.url, null);
    const asked = Object.fromEntries(new URL(allowUrl!).searchParams) as {
      challenge: string;
      state: string;
      from: string;
    };
    const code = fresh.host.serverMoves!.receiver.allow(asked, { kind: "owner", id: "owner", name: "Owner" });
    await sender.allowed({ state: asked.state, code });

    let locked: number | null = null;
    let stall = 0;
    let view: ServerMoveView = move;
    for (let last = performance.now(); view.stage !== "verifying";) {
      await sleep(10);
      const now = performance.now();
      view = sender.current().move!;
      if (view.stage === "failed") throw new Error(view.error ?? "failed");
      if (locked === null && old.host.list().some((b) => b.state === "archived")) locked = now;
      if (locked === null) stall = Math.max(stall, now - last - 10);
      last = now;
    }
    const ended = performance.now();
    await restarted;
    const seconds = (from: number) => `${((ended - from) / 1000).toFixed(1)} s`;
    process.stdout.write(
      `\n[measure] whole move ${seconds(began)}, read-only ${seconds(locked!)}, ${requests} requests, ` +
        `longest stall before the lock ${Math.round(stall)} ms\n`,
    );
    expect(fresh.host.list().every((b) => b.state === "open")).toBe(true);
  },
  30 * 60_000,
);

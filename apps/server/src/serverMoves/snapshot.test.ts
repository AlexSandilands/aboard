import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND, ServerMoveManifest } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { boardFolder } from "../boards/folders.ts";
import { migrationNames } from "../db/database.ts";
import { SERVER_SCHEMA_VERSION } from "../db/serverDatabase.ts";
import { boardsServer, stopServers } from "../test/boards.ts";
import { TEST_SIGN_IN } from "../test/harness.ts";
import { DISK_TEST_TIMEOUT } from "../test/timeouts.ts";
import { assemble, makeSnapshot, readPart, sourceOf, stillMissing, writePart } from "./snapshot.ts";
import { checkStaged } from "./staged.ts";

// The copy a server move sends (ADR 0043): made apart from the data in use, sent in parts that can be sent again, and
// checked whole before anything switches to it.

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

const temps: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-snapshot-`));
  temps.push(dir);
  return dir;
};
afterEach(async () => {
  await stopServers();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function snapshotOfTwoBoards() {
  vi.spyOn(console, "info").mockImplementation(() => {});
  const s = await boardsServer({ role: "cortex", signIn: TEST_SIGN_IN });
  const ctx = s.server.ctx;
  const project = ctx.services.projects.create({ title: "App" });
  const task = ctx.services.tasks.create({ projectId: project.id, title: "Do it" });
  ctx.services.attachments.upload({ taskId: task.id, filename: "shot.png", mime: "image/png", bytes: PNG });
  const side = await s.host.create({ name: "Side", color: 200 });
  const sideCtx = s.host.moving.contextOf(side.id)!;
  sideCtx.services.tasks.create({ projectId: sideCtx.services.projects.create({ title: "Notes" }).id, title: "Two" });
  const boards = s.host.store.boards.all().map((record) => ({
    id: record.id,
    name: record.name,
    active: true,
    folder: boardFolder(s.config, record),
  }));
  const out = temp();
  const made = makeSnapshot(s.config.homeDir, boards, out);
  const manifest: ServerMoveManifest = {
    from: s.server.url,
    ...made,
    serverSchema: SERVER_SCHEMA_VERSION,
    boardSchema: migrationNames().at(-1)!,
  };
  const send = (dir: string, fileIndex: number, index: number) => {
    const file = manifest.files[fileIndex]!;
    writePart(dir, manifest, fileIndex, index, readPart(sourceOf(s.config.homeDir, out, file), file, index));
  };
  return { s, manifest, send };
}

describe("a server move's copy", { timeout: DISK_TEST_TIMEOUT }, () => {
  it("names every database, instance id and image of both boards, with their counts", async () => {
    const { manifest } = await snapshotOfTwoBoards();
    const paths = manifest.files.map((f) => f.path);
    expect(paths).toContain("server.sqlite");
    expect(paths).toContain("data.sqlite");
    expect(paths.filter((p) => p.endsWith("/data.sqlite"))).toHaveLength(1);
    expect(paths.filter((p) => p.endsWith(".png"))).toHaveLength(1);
    expect(manifest.boards.map((b) => b.tasks).toSorted((a, b) => a - b)).toEqual([1, 1]);
  });

  it("asks again only for the parts that didn't arrive, and rebuilds a whole server from them", async () => {
    const { manifest, send } = await snapshotOfTwoBoards();
    const dir = temp();
    expect(stillMissing(dir, manifest).files).toHaveLength(manifest.files.length);
    // Cut short: every file but the last arrived, and that one only in part.
    manifest.files.forEach((file, i) => {
      if (i < manifest.files.length - 1) for (let p = 0; p < file.parts; p++) send(dir, i, p);
    });
    const last = manifest.files.length - 1;
    mkdirSync(join(dir, "incoming", String(last)), { recursive: true });
    writeFileSync(join(dir, "incoming", String(last), "0"), Buffer.from("half"));
    expect(stillMissing(dir, manifest).files).toEqual([[last, [0]]]);
    expect(() => assemble(dir, manifest, join(dir, "staged"))).toThrow(/haven't all arrived/);
    send(dir, last, 0);
    expect(stillMissing(dir, manifest).files).toEqual([]);
    const staged = join(dir, "staged");
    assemble(dir, manifest, staged);
    expect(() => checkStaged(staged, manifest)).not.toThrow();

    // A board's database has to be one of the files sent: nothing outside the copy is opened or written into.
    const elsewhere = {
      ...manifest,
      boards: manifest.boards.map((b, i) =>
        i === 0 ? { ...b, database: manifest.files.find((f) => f.kind === "file")!.path } : b,
      ),
    };
    expect(() => checkStaged(staged, elsewhere)).toThrow(/no database for the board/);
    expect(
      ServerMoveManifest.safeParse({
        ...manifest,
        boards: manifest.boards.map((b) => ({ ...b, database: "../../outside.sqlite" })),
      }).success,
    ).toBe(false);
  });

  it("refuses a part that arrived damaged", async () => {
    const { manifest, send } = await snapshotOfTwoBoards();
    const dir = temp();
    manifest.files.forEach((file, i) => {
      for (let p = 0; p < file.parts; p++) send(dir, i, p);
    });
    const image = manifest.files.findIndex((f) => f.path.endsWith(".png"));
    const damaged = Buffer.from(PNG);
    damaged.writeUInt8(damaged.readUInt8(damaged.length - 1) ^ 0xff, damaged.length - 1);
    writeFileSync(join(dir, "incoming", String(image), "0"), damaged);
    expect(() => assemble(dir, manifest, join(dir, "staged"))).toThrow(/arrived damaged/);
  });
});

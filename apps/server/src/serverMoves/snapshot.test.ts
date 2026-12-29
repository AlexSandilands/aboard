import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BRAND, SERVER_MOVE_MAX_BYTES, SERVER_MOVE_PART_BYTES, ServerMoveManifest } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { boardFolder } from "../boards/folders.ts";
import { migrationNames } from "../db/database.ts";
import { SERVER_SCHEMA_VERSION } from "../db/serverDatabase.ts";
import { boardsServer, stopServers } from "../test/boards.ts";
import { TEST_SIGN_IN } from "../test/harness.ts";
import { DISK_TEST_TIMEOUT } from "../test/timeouts.ts";
import {
  assemble,
  checkSize,
  imagesMissing,
  keepOnly,
  listImages,
  makeSnapshot,
  readPart,
  sourceOf,
  stillMissing,
  writeImagePart,
  writePart,
} from "./snapshot.ts";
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
    const lastOne = join(dir, "incoming", manifest.files[last]!.sha256);
    mkdirSync(lastOne, { recursive: true });
    writeFileSync(join(lastOne, "0"), Buffer.from("half"));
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
    const image = manifest.files.find((f) => f.path.endsWith(".png"))!;
    const damaged = Buffer.from(PNG);
    damaged.writeUInt8(damaged.readUInt8(damaged.length - 1) ^ 0xff, damaged.length - 1);
    writeFileSync(join(dir, "incoming", image.sha256, "0"), damaged);
    expect(() => assemble(dir, manifest, join(dir, "staged"))).toThrow(/arrived damaged/);
  });

  it("takes parts in any order, and twice", async () => {
    const { manifest, send } = await snapshotOfTwoBoards();
    const dir = temp();
    const parts = manifest.files.flatMap((file, i) => Array.from({ length: file.parts }, (_, p) => [i, p] as const));
    for (const [i, p] of [...parts.toReversed(), ...parts]) send(dir, i, p);
    assemble(dir, manifest, join(dir, "staged"));
    expect(() => checkStaged(join(dir, "staged"), manifest)).not.toThrow();
  });
});

describe("the images that go ahead of a server move's copy", () => {
  const BIG = Buffer.alloc(SERVER_MOVE_PART_BYTES * 2 + 10, "a");
  const contentOf = (bytes: Buffer) => ({
    bytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    parts: Math.ceil(bytes.length / SERVER_MOVE_PART_BYTES),
  });
  const partOf = (bytes: Buffer, index: number) =>
    bytes.subarray(index * SERVER_MOVE_PART_BYTES, (index + 1) * SERVER_MOVE_PART_BYTES);
  const manifestOf = (...files: Buffer[]) =>
    ({ files: files.map((bytes, i) => ({ path: `f${i}`, kind: "file", ...contentOf(bytes) })) }) as Pick<
      ServerMoveManifest,
      "files"
    > as ServerMoveManifest;

  it("are refused before any goes when they are more than a move takes", () => {
    const half = { bytes: SERVER_MOVE_MAX_BYTES / 2 };
    expect(() => checkSize([half, half])).not.toThrow();
    expect(() => checkSize([half, half, { bytes: 1 }])).toThrow("17 GB, more than a move takes");
  });

  it("lists each image once by its content, and leaves out one deleted meanwhile", async () => {
    const [first, second] = [temp(), temp()];
    for (const [folder, name, bytes] of [
      [first, "t1/a.png", PNG],
      [first, "t2/b.png", PNG],
      [second, "t3/c.png", BIG],
      [second, "t3/empty.png", Buffer.alloc(0)],
    ] as const) {
      mkdirSync(dirname(join(folder, "attachments", name)), { recursive: true });
      writeFileSync(join(folder, "attachments", name), bytes);
    }
    const images = await listImages([{ folder: first }, { folder: second }, { folder: temp() }]);
    expect(images.map(({ bytes, sha256, parts }) => ({ bytes, sha256, parts }))).toEqual([
      contentOf(PNG),
      contentOf(BIG),
    ]);
  });

  it("count as arrived once whole, in any order and twice, wherever the final list has them", () => {
    const dir = temp();
    const images = [contentOf(PNG), contentOf(BIG)];
    expect(imagesMissing(dir, images).files).toEqual([
      [0, [0]],
      [1, [0, 1, 2]],
    ]);
    for (const part of [2, 0, 0]) writeImagePart(dir, images, 1, part, partOf(BIG, part));
    // Carried on after a restart: only the part that didn't come. Not whole, so the final list still wants all of it.
    expect(imagesMissing(dir, images).files).toEqual([
      [0, [0]],
      [1, [1]],
    ]);
    expect(stillMissing(dir, manifestOf(BIG)).files).toEqual([[0, [0, 1, 2]]]);
    writeImagePart(dir, images, 1, 1, partOf(BIG, 1));
    writeImagePart(dir, images, 1, 1, partOf(BIG, 1));
    expect(imagesMissing(dir, images).files).toEqual([[0, [0]]]);
    const manifest = manifestOf(Buffer.from("new"), BIG, BIG);
    expect(stillMissing(dir, manifest).files).toEqual([[0, [0]]]);
    writePart(dir, manifest, 0, 0, Buffer.from("new"));
    assemble(dir, manifest, join(dir, "staged"));
    expect(readFileSync(join(dir, "staged", "f2")).equals(BIG)).toBe(true);
  });

  it("are dropped when they aren't what they were listed as, or the final list doesn't have them", () => {
    const dir = temp();
    const images = [contentOf(PNG), contentOf(BIG)];
    const changed = Buffer.from(PNG);
    changed.writeUInt8(changed.readUInt8(20) ^ 0xff, 20);
    writeImagePart(dir, images, 0, 0, changed);
    expect(imagesMissing(dir, images).files[0]).toEqual([0, [0]]);
    writeImagePart(dir, images, 0, 0, PNG);
    writeImagePart(dir, images, 1, 0, partOf(BIG, 0));
    keepOnly(dir, manifestOf(BIG));
    expect(readdirSync(join(dir, "incoming"))).toEqual([]);
    expect(existsSync(join(dir, "ahead"))).toBe(false);
    expect(() => writeImagePart(dir, images, 1, 2, partOf(BIG, 0))).toThrow(/wrong size/);
    expect(() => writeImagePart(dir, images, 2, 0, PNG)).toThrow(/no file 2/);
  });
});

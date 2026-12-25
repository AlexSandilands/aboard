import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BRAND } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeBucket, TEST_BUCKET } from "../../test/fakeBucket.ts";
import { createTestHarness } from "../../test/harness.ts";
import { createBucketIntegration } from "./index.ts";
import { createBucketStore } from "./s3.ts";

const png = (size = 64): Uint8Array => {
  const bytes = new Uint8Array(size).fill(7);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return bytes;
};
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), `${BRAND.id}-bucket-`));
  dirs.push(dataDir);
  let time = new Date("2026-12-14T10:00:00.000Z").getTime();
  const now = () => new Date(time);
  const fake = createFakeBucket();
  fake.state.now = now;
  const h = createTestHarness({
    role: "cortex",
    bucket: TEST_BUCKET,
    attachmentsDir: join(dataDir, "attachments"),
    integrations: { bucketFetch: fake.fetch, now },
  });
  const warnings: string[] = [];
  const dbPath = join(dataDir, "data.sqlite");
  const bucket = createBucketIntegration({
    bucket: TEST_BUCKET,
    store: createBucketStore(TEST_BUCKET, { fetch: fake.fetch }),
    services: () => h.services,
    dbPath,
    now,
    log: { warn: (line: string) => warnings.push(line) },
  });
  const project = h.services.projects.create({ title: "Alpha", repository: "https://github.com/acme/alpha" });
  const task = h.services.tasks.create({ projectId: project.id, title: "Bug" });
  const paste = (taskId: string | null = task.id) =>
    h.services.attachments.upload({ taskId, filename: "shot.png", mime: "image/png", bytes: png() });
  /** The images' files, as a server brought back from its bucket has them: none. */
  const emptyVolume = () => rmSync(join(dataDir, "attachments"), { recursive: true, force: true });
  const images = () => [...fake.files.keys()].filter((key) => key.startsWith("cortex-images/"));
  return {
    ...h,
    dataDir,
    dbPath,
    fake,
    bucket,
    warnings,
    task,
    paste,
    emptyVolume,
    images,
    wait: (ms: number) => {
      time += ms;
    },
  };
}

describe("images in the bucket", () => {
  it("copies each image once, to a folder beside the database's", async () => {
    const { bucket, paste, images, fake, wait } = setup();
    const image = paste();
    const unclaimed = paste(null);
    expect(bucket.status().images).toMatchObject({ copied: 0, waiting: 2, missing: 0 });
    await bucket.pass();
    expect(images().sort()).toEqual([image, unclaimed].map(({ id }) => `cortex-images/${id}.png`).sort());
    expect(fake.files.get(`cortex-images/${image.id}.png`)!.bytes).toEqual(png());
    expect(bucket.status().images).toEqual({
      copied: 2,
      waiting: 0,
      missing: 0,
      lastCopiedAt: "2026-12-14T10:00:00.000Z",
      error: null,
    });
    wait(5_000);
    await bucket.pass();
    expect(fake.requests.filter((r) => r.method === "PUT")).toHaveLength(2);
  });

  it("copies an image a connected machine sent", async () => {
    const { bucket, services, task, images } = setup();
    const id = crypto.randomUUID();
    services.attachments.adopt({ id, taskId: task.id, filename: "a.png", mime: "image/png", bytes: png() });
    await bucket.pass();
    expect(images()).toEqual([`cortex-images/${id}.png`]);
  });

  it("says why a copy failed, and tries again a minute later", async () => {
    const { bucket, paste, images, fake, wait, warnings } = setup();
    paste();
    fake.state.refuse = "InvalidAccessKeyId";
    await bucket.pass();
    expect(bucket.status().images).toMatchObject({ waiting: 1 });
    expect(bucket.status().images.error).toContain("InvalidAccessKeyId");
    expect(warnings.filter((w) => w.includes("images"))).toHaveLength(1);

    fake.state.refuse = null;
    wait(5_000);
    await bucket.pass();
    expect(images()).toEqual([]);
    wait(MINUTE);
    await bucket.pass();
    expect(images()).toHaveLength(1);
    expect(bucket.status().images).toMatchObject({ copied: 1, waiting: 0, error: null });
  });

  it("gives up on a pass when the bucket can't be reached, rather than trying every image", async () => {
    const { bucket, paste, fake, wait } = setup();
    await bucket.pass();
    for (let i = 0; i < 10; i++) paste();
    fake.state.down = true;
    fake.requests.length = 0;
    wait(5_000);
    await bucket.pass();
    expect(fake.requests.filter((r) => r.method === "PUT")).toHaveLength(3);
  });

  it("brings the files back after a restore, and doesn't copy them again", async () => {
    const { bucket, paste, emptyVolume, services, fake, db } = setup();
    const image = paste();
    await bucket.pass();
    emptyVolume();
    // The database went back to before the copy was recorded.
    db.exec("DELETE FROM image_copies");
    expect(bucket.status().images).toMatchObject({ missing: 1, waiting: 0 });

    const restarted = createBucketIntegration({
      bucket: TEST_BUCKET,
      store: createBucketStore(TEST_BUCKET, { fetch: fake.fetch }),
      services: () => services,
      dbPath: "/nonexistent/data.sqlite",
      log: { warn: () => {} },
    });
    fake.requests.length = 0;
    await restarted.pass();
    expect(services.attachments.read(image.id).bytes).toEqual(Buffer.from(png()));
    expect(fake.requests.some((r) => r.method === "PUT")).toBe(false);
    expect(restarted.status().images).toMatchObject({ copied: 1, missing: 0, error: null });
  });

  it("fetches an image that is asked for before its turn", async () => {
    const { bucket, paste, emptyVolume, request, fake } = setup();
    const image = paste();
    await bucket.pass();
    emptyVolume();
    fake.requests.length = 0;
    const [first, second] = await Promise.all([
      request(`/api/attachments/${image.id}`),
      request(`/api/attachments/${image.id}`),
    ]);
    expect(first.status).toBe(200);
    expect(new Uint8Array(await first.arrayBuffer())).toEqual(png());
    expect(second.status).toBe(200);
    expect(fake.requests).toHaveLength(1);
  });

  it("fetches an image an agent on a machine asks for before its turn", async () => {
    const { bucket, paste, emptyVolume, integrations } = setup();
    const image = paste();
    await bucket.pass();
    emptyVolume();
    const reply = (await integrations.fleetSync.ask("machine", "attachment", { id: image.id })) as { data: string };
    expect(new Uint8Array(Buffer.from(reply.data, "base64"))).toEqual(png());
  });

  it("leaves an image the bucket hasn't got missing, and asks again only the next day", async () => {
    const { bucket, paste, emptyVolume, request, fake, wait } = setup();
    const image = paste();
    emptyVolume();
    await bucket.pass();
    const asked = () => fake.requests.filter((r) => r.key === `cortex-images/${image.id}.png`).length;
    expect(asked()).toBe(1);
    expect(bucket.status().images).toMatchObject({ copied: 0, waiting: 0, missing: 1, error: null });
    wait(2 * MINUTE);
    await bucket.pass();
    expect(asked()).toBe(1);
    expect((await request(`/api/attachments/${image.id}`)).status).toBe(404);
    wait(DAY);
    await bucket.pass();
    expect(asked()).toBe(3);
  });

  it("copies an image again that the bucket lost", async () => {
    const { bucket, paste, images, fake, wait } = setup();
    paste();
    await bucket.pass();
    fake.files.clear();
    wait(DAY);
    await bucket.pass();
    expect(images()).toHaveLength(1);
  });

  it("deletes an image from the bucket seven days after it was deleted on the board", async () => {
    const { bucket, paste, images, services, wait } = setup();
    const image = paste();
    const kept = paste();
    await bucket.pass();
    services.attachments.discard([image.id]);
    wait(MINUTE);
    await bucket.pass();
    expect(bucket.status().images.copied).toBe(1);
    wait(7 * DAY - MINUTE);
    await bucket.pass();
    expect(images()).toHaveLength(2);
    wait(2 * MINUTE);
    await bucket.pass();
    expect(images()).toEqual([`cortex-images/${kept.id}.png`]);
  });

  it("goes on copying beside images whose copies are damaged", async () => {
    const { bucket, paste, images, fake, emptyVolume, warnings, wait } = setup();
    const damaged = [paste(), paste(), paste()];
    await bucket.pass();
    emptyVolume();
    for (const { id } of damaged) fake.files.get(`cortex-images/${id}.png`)!.bytes = png(10);
    const fresh = paste();
    wait(MINUTE);
    await bucket.pass();
    expect(images()).toContain(`cortex-images/${fresh.id}.png`);
    expect(bucket.status().images).toMatchObject({ copied: 4, missing: 3, error: null });
    expect(warnings).toHaveLength(3);
    // They aren't asked for again each minute.
    wait(MINUTE);
    await bucket.pass();
    expect(warnings).toHaveLength(3);
  });

  it("doesn't delete an image that came back in the meantime", async () => {
    const { bucket, paste, images, services, task, wait } = setup();
    const image = paste();
    await bucket.pass();
    services.attachments.discard([image.id]);
    wait(MINUTE);
    await bucket.pass();
    services.attachments.adopt({
      id: image.id,
      taskId: task.id,
      filename: "shot.png",
      mime: "image/png",
      bytes: png(),
    });
    wait(8 * DAY);
    await bucket.pass();
    expect(images()).toHaveLength(1);
    expect(bucket.status().images.copied).toBe(1);
  });
});

describe("without a bucket", () => {
  it("serves and misses images as it always did", async () => {
    const h = createTestHarness({ role: "cortex" });
    expect((await h.request("/api/attachments/00000000-0000-4000-8000-000000000000")).status).toBe(404);
    await h.integrations.bringImage("00000000-0000-4000-8000-000000000000");
  });
});

describe("the copy of the database", () => {
  const change = (n: number) => {
    const id = n.toString(16).padStart(16, "0");
    return `${id}-${id}.ltx`;
  };

  it("is as new as the last change in the bucket, and stuck once one doesn't get there", async () => {
    const { bucket, dataDir, fake, wait } = setup();
    const local = join(dataDir, ".data.sqlite-litestream", "ltx", "0");
    // Litestream makes its folder a moment after the server starts.
    await bucket.pass();
    expect(bucket.status().database).toEqual({ lastCopiedAt: null, error: null, waiting: 1 });
    wait(MINUTE);
    await bucket.pass();
    expect(bucket.status().database).toMatchObject({ lastCopiedAt: null });
    expect(bucket.status().database.error).toContain("Litestream isn't running");

    mkdirSync(local, { recursive: true });
    const write = (n: number, at: string) => {
      writeFileSync(join(local, change(n)), "");
      utimesSync(join(local, change(n)), new Date(at), new Date(at));
    };
    write(9, "2026-12-14T10:00:00Z");
    write(10, "2026-12-14T10:00:30Z");
    for (const n of [9, 10]) {
      fake.files.set(`cortex/0000/${change(n)}`, { bytes: new Uint8Array(), at: `2026-12-14T10:00:${n}.000Z` });
    }
    // Compacted files of other levels don't count.
    fake.files.set(`cortex/0001/${change(99)}`, { bytes: new Uint8Array(), at: "2030-01-01T00:00:00.000Z" });
    wait(MINUTE);
    await bucket.pass();
    expect(bucket.status().database).toEqual({ lastCopiedAt: "2026-12-14T10:00:10.000Z", error: null, waiting: 0 });

    write(11, "2026-12-14T10:02:50Z");
    wait(MINUTE);
    await bucket.pass();
    expect(bucket.status().database.error).toBeNull();
    wait(MINUTE);
    await bucket.pass();
    expect(bucket.status().database).toMatchObject({ lastCopiedAt: "2026-12-14T10:00:10.000Z" });
    expect(bucket.status().database.error).toContain("haven't reached the bucket");
    expect(existsSync(local)).toBe(true);
  });

  it("is offered to Litestream again until it has it, by a write of the file that changes nothing", async () => {
    const { bucket, dataDir, dbPath, wait } = setup();
    const db = new DatabaseSync(dbPath);
    db.exec(
      "PRAGMA journal_mode = WAL; CREATE TABLE t (x); INSERT INTO t VALUES (1); PRAGMA wal_checkpoint(TRUNCATE);",
    );
    const old = new Date("2026-01-01T00:00:00Z");
    const written = async () => {
      utimesSync(dbPath, old, old);
      wait(MINUTE);
      await bucket.pass();
      return statSync(dbPath).mtimeMs !== old.getTime();
    };
    expect(await written()).toBe(true);
    expect(await written()).toBe(true);
    expect(db.prepare("SELECT x FROM t").all()).toEqual([{ x: 1 }]);
    mkdirSync(join(dataDir, ".data.sqlite-litestream", "ltx", "0"), { recursive: true });
    expect(await written()).toBe(false);
    db.close();
  });

  it("is offered again at the next look when it is still locked, which is no trouble with the bucket", async () => {
    const { bucket, dbPath } = setup();
    const db = new DatabaseSync(dbPath);
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (x); PRAGMA wal_checkpoint(TRUNCATE); BEGIN IMMEDIATE;");
    const old = new Date("2026-01-01T00:00:00Z");
    utimesSync(dbPath, old, old);
    await bucket.pass();
    expect(bucket.status().database.error).toBeNull();
    expect(statSync(dbPath).mtimeMs).toBe(old.getTime());
    db.exec("ROLLBACK");
    await bucket.pass();
    expect(statSync(dbPath).mtimeMs).not.toBe(old.getTime());
    db.close();
  });

  it("says when the bucket can't be read", async () => {
    const { bucket, fake } = setup();
    fake.state.refuse = "AccessDenied";
    await bucket.pass();
    expect(bucket.status().database.error).toContain("AccessDenied");
  });
});

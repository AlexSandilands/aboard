import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ListedBoard } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBucketStore } from "../integrations/bucket/s3.ts";
import { createBucketIntegration } from "../integrations/bucket/index.ts";
import { openBoards, type BoardHost } from "./host.ts";
import { createBucketCopies } from "./bucketCopies.ts";
import { boardInBucket } from "../bucketConfig.ts";
import { createFakeBucket, TEST_BUCKET } from "../test/fakeBucket.ts";
import { TEST_SIGN_IN, withoutProcesses } from "../test/harness.ts";
import { serverConfig } from "../test/serverConfig.ts";
import { SERVER_WAIT } from "../test/timeouts.ts";

// What a cloud server's bucket holds of its boards (docs/features/cortex.md#several-boards), and for how long. The
// databases' copies are Litestream's, which the image's own test runs.

const DAY = 24 * 60 * 60 * 1000;
const PNG = new Uint8Array(64).fill(7);
PNG.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const LTX = "0000/0000000000000001-0000000000000001.ltx";

const ended: Array<() => void> = [];
afterEach(() => {
  for (const end of ended.splice(0).toReversed()) end();
});

async function setup({ pollers = false } = {}) {
  const fake = createFakeBucket();
  const config = { ...serverConfig(), role: "cortex" as const, signIn: TEST_SIGN_IN, bucket: TEST_BUCKET, pollers };
  const closed = () => new Response(null, { status: 503 });
  const open = (): BoardHost => {
    const host = openBoards({
      config,
      overrides: withoutProcesses({ bucketFetch: fake.fetch, log: { warn: () => {}, info: () => {} } }),
      app: () => closed,
      closedApp: () => closed,
    });
    ended.push(() => host.close());
    return host;
  };
  ended.push(() => rmSync(config.homeDir, { recursive: true, force: true }));
  const host = open();
  const add = (name: string) => host.create({ name, color: 200 }, host.defaultId());
  const ctxOf = ({ id }: Pick<ListedBoard, "id">) => host.readable().find((board) => board.id === id)!.ctx;
  const paste = (board: ListedBoard) => {
    const { projects, tasks, attachments } = ctxOf(board).services;
    const project = projects.create({ title: "Alpha", repository: "https://github.com/acme/alpha" });
    const task = tasks.create({ projectId: project.id, title: "Bug" });
    return attachments.upload({ taskId: task.id, filename: "a.png", mime: "image/png", bytes: PNG });
  };
  return { fake, config, host, add, ctxOf, paste, keys: () => [...fake.files.keys()].toSorted() };
}

const put = (fake: ReturnType<typeof createFakeBucket>, ...keys: string[]) => {
  for (const key of keys) fake.files.set(key, { bytes: PNG, at: new Date().toISOString() });
};

describe("a board's images in the bucket", () => {
  it("go to a folder of the board's own, also once it is archived", async () => {
    const { host, add, paste, keys } = await setup({ pollers: true });
    const [main] = host.list() as [ListedBoard];
    const work = await add("Work");
    host.start();
    const [first, second] = [paste(main), paste(work)];
    // Archived before its next look for images, so this one is the archived board's to copy.
    await host.archive(work.id);
    await vi.waitFor(() => expect(keys()).toContain(`cortex-boards/${work.id}/images/${second.id}.png`), SERVER_WAIT);
    await vi.waitFor(() => expect(keys()).toContain(`cortex-images/${first.id}.png`), SERVER_WAIT);
    expect(keys()).toHaveLength(2);
  }, 15_000);

  it("are copied for an archived board without a write to its database, and only once", async () => {
    const { host, add, paste, ctxOf, fake } = await setup();
    const work = await add("Work");
    const image = paste(work);
    await host.archive(work.id);
    const ctx = ctxOf(work);
    const bucket = boardInBucket(TEST_BUCKET, { id: work.id, first: false }, "data.sqlite");
    let time = Date.now();
    const copies = createBucketIntegration({
      bucket,
      store: createBucketStore(bucket, { fetch: fake.fetch }),
      services: () => ctx.services,
      dbPath: join(work.folder, "data.sqlite"),
      readOnly: true,
      now: () => new Date(time),
      log: { warn: () => {} },
    });
    expect(copies.status().images).toMatchObject({ copied: 0, waiting: 1 });
    await copies.pass();
    expect(copies.status().images).toMatchObject({ copied: 1, waiting: 0, missing: 0, error: null });
    // A day on it looks at what the bucket has again, and the file is gone from here.
    rmSync(join(work.folder, "attachments"), { recursive: true, force: true });
    time += DAY;
    await copies.pass();
    expect(ctx.services.attachments.read(image.id).bytes).toEqual(Buffer.from(PNG));
    expect(copies.status().images).toMatchObject({ copied: 1, waiting: 0, missing: 0, error: null });
    expect(fake.requests.filter(({ method }) => method === "PUT")).toHaveLength(1);
  });
});

describe("the copies of a deleted board", () => {
  const copiesOf = (s: Awaited<ReturnType<typeof setup>>, time: () => number) =>
    createBucketCopies({
      bucket: TEST_BUCKET,
      homeDir: s.config.homeDir,
      boards: s.host.store.boards,
      log: { warn: () => {} },
      fetch: s.fake.fetch,
      now: () => new Date(time()),
    });

  it("stay for a week, and then go without touching another board's", async () => {
    const s = await setup();
    const [work, other] = [await s.add("Work"), await s.add("Other")];
    const theirs = [`cortex-boards/${work.id}/data.sqlite/${LTX}`, `cortex-boards/${work.id}/images/x.png`];
    const rest = [`cortex-boards/${other.id}/data.sqlite/${LTX}`, `cortex/${LTX}`, `cortex-server/${LTX}`];
    put(s.fake, ...theirs, ...rest);
    await s.host.archive(work.id);
    await s.host.delete(work.id, "Work");

    let time = Date.now() + 6 * DAY;
    const copies = copiesOf(s, () => time);
    await copies.pass();
    expect(s.keys()).toEqual([...theirs, ...rest].toSorted());
    time += 2 * DAY;
    s.fake.state.down = true;
    await copies.pass();
    expect(s.host.store.boards.deleted()).toMatchObject([{ id: work.id, copiesGone: false }]);
    s.fake.state.down = false;
    time += DAY;
    await copies.pass();
    expect(s.keys()).toEqual(rest.toSorted());
    expect(s.host.store.boards.deleted()).toMatchObject([{ id: work.id, copiesGone: true }]);
  });

  it("are only Litestream's files and the images for the first board, whose folder its owner chose", async () => {
    const s = await setup();
    const [main] = s.host.list() as [ListedBoard];
    const work = await s.add("Work");
    const rest = [`cortex-boards/${work.id}/data.sqlite/${LTX}`, "cortex/notes.txt", `cortex/old/${LTX}`];
    put(s.fake, `cortex/${LTX}`, "cortex-images/x.png", ...rest);
    await s.host.archive(main.id);
    await s.host.delete(main.id, main.name);
    await copiesOf(s, () => Date.now() + 8 * DAY).pass();
    expect(s.keys()).toEqual(rest.toSorted());
  });
});

describe("the copy of the list of boards", () => {
  it("is part of how each board's backup is doing", async () => {
    const s = await setup();
    let time = Date.now();
    const copies = createBucketCopies({
      bucket: TEST_BUCKET,
      homeDir: s.config.homeDir,
      boards: s.host.store.boards,
      log: { warn: () => {} },
      fetch: s.fake.fetch,
      now: () => new Date(time),
    });
    const local = join(s.config.homeDir, ".server.sqlite-litestream", "ltx", "0");
    mkdirSync(local, { recursive: true });
    writeFileSync(join(local, "0000000000000001-0000000000000001.ltx"), "");
    put(s.fake, `cortex-server/${LTX}`);
    await copies.pass();
    expect(copies.problem()).toBeNull();

    writeFileSync(join(local, "0000000000000002-0000000000000002.ltx"), "");
    time += 5 * 60_000;
    await copies.pass();
    expect(copies.problem()).toContain("The list of boards: The latest changes haven't reached the bucket");

    const { services } = s.host.readable()[0]!.ctx;
    const board = createBucketIntegration({
      bucket: TEST_BUCKET,
      store: createBucketStore(TEST_BUCKET, { fetch: s.fake.fetch }),
      services: () => services,
      dbPath: s.config.dbPath,
      listProblem: () => copies.problem(),
    });
    expect(board.status().database.error).toContain("The list of boards");
  });
});

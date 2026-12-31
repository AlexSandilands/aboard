import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  ACTIVE_COMMAND_LIMITS,
  AGENT_HARNESSES,
  brandEnv,
  commandAnswerPath,
  COMMAND_CLAIM_HEADER,
  COMMAND_FILES_PATH,
  MOVE_PART_BYTES,
} from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { boardsServer, stopServers, type BoardsServer } from "../../server/src/test/boards.ts";
import { LOCAL_SIGN_IN } from "../../server/src/test/serverConfig.ts";
import { DISK_TEST_TIMEOUT, SERVER_WAIT } from "../../server/src/test/timeouts.ts";
import { publish } from "./boardFile.ts";
import { removeHomes, testCli, type TestCli } from "./testCli.ts";

// `boards export` and `boards import`, whose file goes beside the command (docs/features/cli.md#files).

afterEach(async () => {
  await stopServers();
  removeHomes();
});

const AGENT = AGENT_HARNESSES["claude-code"].idEnvVar;

async function cortexWithTask() {
  const s = await boardsServer({ signIn: LOCAL_SIGN_IN });
  const { services } = s.host.contexts()[0]!;
  const project = services.projects.create({ title: "App", repository: "github.com/acme/app" });
  services.tasks.create({ title: "Fix the sum", projectId: project.id });
  return { s, services };
}

function terminal(s: BoardsServer): TestCli {
  const t = testCli({ patienceMs: 20_000 });
  const { token } = s.host.contexts()[0]!.services.devices.add({ kind: "cli", name: "laptop" });
  Object.assign(t.cli.env, { [brandEnv("SERVER")]: s.server.url, [brandEnv("KEY")]: token });
  return t;
}

/** Answers what waits, as the owner on the board, and gives what they were asked. */
async function answer(s: BoardsServer, yes = true) {
  const asked = await vi.waitFor(() => {
    const [first] = s.host.commands.waiting();
    expect(first).toBeDefined();
    return first!;
  }, SERVER_WAIT);
  await s.json(commandAnswerPath(asked.id), { method: "POST", json: { yes } });
  return asked;
}

/** The files that wait there to be imported. */
const uploads = (s: BoardsServer): string[] => {
  const folder = join(s.config.homeDir, "board-files");
  return existsSync(folder) ? readdirSync(folder) : [];
};

describe("board files from a terminal", { timeout: DISK_TEST_TIMEOUT }, () => {
  it("saves a board to a file for its owner at once, never over another, and adds it elsewhere after a yes", async () => {
    const { s } = await cortexWithTask();
    const t = terminal(s);
    const [board] = await s.list();
    expect((await t.type("boards", "export")).said).toMatch(/Name one board, or pass --all/);

    const saved = await t.type("boards", "export", board!.name, "-o", "it.boards");
    expect([saved.exit, saved.out]).toEqual([0, expect.stringContaining(`Saved ${join(t.home, "it.boards")}`)]);
    const bytes = readFileSync(join(t.home, "it.boards"));
    expect(bytes.toString("utf8")).toContain("Fix the sum");
    // Windows has no such modes.
    expect(statSync(join(t.home, "it.boards")).mode & 0o077 & (process.platform === "win32" ? 0 : 0o777)).toBe(0);

    const over = await t.type("boards", "export", "--all", "-o", "it.boards");
    expect([over.exit, over.said]).toEqual([1, expect.stringMatching(/there is a file of that name already/)]);
    expect(readFileSync(join(t.home, "it.boards")).equals(bytes)).toBe(true);
    // In this folder, under its own name.
    const own = JSON.parse((await t.type("boards", "export", "--all", "--json")).out) as { savedTo: string };
    expect([dirname(own.savedTo), basename(own.savedTo)]).toEqual([
      t.home,
      expect.stringMatching(/-\d{4}-\d\d-\d\d\.boards$/),
    ]);

    const other = await boardsServer({ signIn: LOCAL_SIGN_IN });
    const there = terminal(other);
    writeFileSync(join(there.home, "it.boards"), bytes);
    const adding = there.type("boards", "import", "it.boards");
    const asked = await answer(other);
    expect(asked.question).toMatchObject({ title: "Add a board from a file?", always: true });
    expect(asked.question!.facts).toEqual(
      expect.arrayContaining([
        { label: "File", value: expect.stringContaining("it.boards, ") },
        { label: "Board", value: expect.stringContaining("1 task in ") },
      ]),
    );
    const added = await adding;
    expect([added.exit, added.out]).toEqual([0, expect.stringMatching(/^Added 1 board:\n.*: 1 task, /)]);
    expect(await other.list()).toHaveLength(2);
    expect(uploads(other)).toEqual([]);

    const twice = await there.type("boards", "import", "it.boards");
    expect([twice.exit, twice.said]).toEqual([1, expect.stringMatching(/This file was added here on/)]);
    expect(uploads(other)).toEqual([]);
  });

  it("leaves nothing under the file's name when it stops halfway, or its name is taken meanwhile", async () => {
    const { s } = await cortexWithTask();
    const t = terminal(s);
    const real = t.cli.fetch;
    /** The download, of which the first bytes come and then whatever `next` does. */
    const cutOff = (next: () => void | Promise<void>) => {
      t.cli.fetch = async (input, init) => {
        const res = await real(input, init);
        if (!res.headers.has("content-disposition")) return res;
        const whole = new Uint8Array(await res.arrayBuffer());
        const { headers } = res;
        const body = new ReadableStream<Uint8Array>({
          start: (to) => to.enqueue(whole.slice(0, 10)),
          async pull(to) {
            await next();
            to.enqueue(whole.slice(10));
            to.close();
          },
        });
        return new Response(body, { status: 200, headers });
      };
    };
    const files = () => readdirSync(t.home).filter((name) => name.includes("it.boards"));
    let during: string[] = [];
    cutOff(async () => {
      // The file is opened beside the download, so its first bytes can be here before it is.
      during = await vi.waitFor(() => {
        const found = files();
        expect(found).not.toEqual([]);
        return found;
      });
      throw new Error("the line went dead");
    });
    const cut = await t.type("boards", "export", "--all", "-o", "it.boards");
    expect([cut.exit, cut.said]).toEqual([1, expect.stringContaining("the line went dead")]);
    // What a terminal that is killed here would leave: never what looks like a board file.
    expect(during).toEqual([expect.stringMatching(/^\.it\.boards\..*\.part$/)]);
    expect(files()).toEqual([]);

    cutOff(() => writeFileSync(join(t.home, "it.boards"), "mine"));
    const taken = await t.type("boards", "export", "--all", "-o", "it.boards");
    expect([taken.exit, taken.said]).toEqual([1, expect.stringMatching(/there is a file of that name already/)]);
    expect(files()).toEqual(["it.boards"]);
    expect(readFileSync(join(t.home, "it.boards"), "utf8")).toBe("mine");
  });

  it("replaces nothing on a disk without links, whatever comes at the last moment", () => {
    const { home } = testCli();
    const [from, to] = [join(home, ".it.part"), join(home, "it.boards")];
    const noLinks = (meanwhile = () => {}) => {
      meanwhile();
      throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    };
    writeFileSync(from, "whole");
    expect(() => publish(from, to, () => noLinks(() => writeFileSync(to, "mine")))).toThrow(
      expect.objectContaining({ code: "EEXIST" }),
    );
    expect([readFileSync(to, "utf8"), readFileSync(from, "utf8")]).toEqual(["mine", "whole"]);

    const free = join(home, "free.boards");
    publish(from, free, () => noLinks());
    expect([readFileSync(free, "utf8"), existsSync(from)]).toEqual(["whole", false]);
    // One that can't be renamed gives the name back.
    expect(() => publish(from, join(home, "none.boards"), () => noLinks())).toThrow(/ENOENT/);
    expect(existsSync(join(home, "none.boards"))).toBe(false);
  });

  it("has an agent's export wait, and gives the file to that agent alone", async () => {
    const { s } = await cortexWithTask();
    const t = terminal(s);
    t.cli.env[AGENT] = "11111111-1111-4111-8111-111111111111";
    const saving = t.type("boards", "export", "--all", "-o", "all.boards");
    const asked = await answer(s);
    const { exit, said } = await saving;
    expect(exit).toBe(0);
    expect(existsSync(join(t.home, "all.boards"))).toBe(true);
    const claim = new RegExp(`Request ${asked.id}\\.([\\w-]+)\\.`).exec(said)![1]!;

    const handle = `${asked.id}.${claim}`;
    const get = async (cli: TestCli, query = "", shows = claim) =>
      (
        await cli.cli.fetch(`${s.server.url}/api/commands/${asked.id}/file${query}`, {
          headers: { authorization: `Bearer ${cli.cli.env[brandEnv("KEY")]}`, [COMMAND_CLAIM_HEADER]: shows },
        })
      ).status;
    expect(await get(t, "?agent=claude-code")).toBe(200);
    // Another agent with this key, which has the id from the list.
    expect(await get(t, "?agent=codex", "guessed")).toBe(404);
    const other = await t.type("requests", "wait", asked.id, "-o", "other.boards");
    expect(other).toMatchObject({ exit: 1, said: expect.stringContaining("the longer id that its command printed") });
    expect(existsSync(join(t.home, "other.boards"))).toBe(false);
    // Another computer's agent, and the owner's own terminal, ran no such command.
    expect([await get(terminal(s), "?agent=claude-code"), await get(t)]).toEqual([404, 404]);

    // Picked up later, by the id it printed.
    const later = await t.type("requests", "wait", handle, "-o", "later.boards");
    expect([later.exit, existsSync(join(t.home, "later.boards"))]).toEqual([0, true]);
  });

  it("puts only the boards the yes named in the file, whatever came since", async () => {
    const { s } = await cortexWithTask();
    const t = terminal(s);
    t.cli.env[AGENT] = "11111111-1111-4111-8111-111111111111";
    const early = t.type("boards", "export", "--all", "-o", "early.boards");
    await vi.waitFor(() => expect(s.host.commands.waiting()).toHaveLength(1), SERVER_WAIT);
    await s.add("Private");
    await answer(s);
    expect(await early).toMatchObject({ exit: 1, said: expect.stringContaining("changed since this was asked") });
    expect(existsSync(join(t.home, "early.boards"))).toBe(false);

    const saving = t.type("boards", "export", "--all", "-o", "both.boards");
    const asked = await answer(s);
    expect(asked.question!.facts[0]!.value).toContain("Private");
    const { said } = await saving;
    const handle = /Request (\S+)\.$/m.exec(said)![1]!;
    expect(handle.startsWith(`${asked.id}.`)).toBe(true);
    await s.add("Secret");
    const later = await t.type("requests", "wait", handle, "-o", "later.boards");
    expect([later.exit, later.out]).toEqual([0, expect.not.stringContaining("Secret")]);
    const file = readFileSync(join(t.home, "later.boards"), "utf8");
    expect(file).toContain("Private");
    expect(file).not.toContain("Secret");
  });

  it("keeps nothing of a file whose import is refused before it can wait for a yes", async () => {
    const { s } = await cortexWithTask();
    const t = terminal(s);
    await t.type("boards", "export", "--all", "-o", "all.boards");
    for (let i = 0; i < ACTIVE_COMMAND_LIMITS.waitingPerDevice; i++)
      await t.type("keys", "create", `key ${i}`, "--no-wait");
    const refused = await t.type("boards", "import", "all.boards");
    expect([refused.exit, refused.said]).toEqual([1, expect.stringContaining("Too many commands wait")]);
    expect(uploads(s)).toEqual([]);
  });

  it("refuses what is no board file before it is sent, and keeps nothing of one that got a no", async () => {
    const { s } = await cortexWithTask();
    const t = terminal(s);
    writeFileSync(join(t.home, "notes.txt"), "hello");
    writeFileSync(join(t.home, "fake.boards"), "hello\n");
    for (const [file, says] of [
      ["notes.txt", /isn't a board file/],
      ["fake.boards", /isn't a board file/],
      ["none.boards", /there is no such file/],
      [".", /it is a folder/],
    ] as const) {
      const refused = await t.type("boards", "import", file);
      expect([file, refused.exit, refused.said]).toEqual([file, 2, expect.stringMatching(says)]);
    }
    await t.type("boards", "export", "--all", "-o", "all.boards");
    // Its boards are here, but it was never added from a file, so that alone doesn't refuse it.
    const adding = t.type("boards", "import", "all.boards");
    await answer(s, false);
    expect((await adding).said).toMatch(/said no on the board/);
    expect(uploads(s)).toEqual([]);
    expect(await s.list()).toHaveLength(1);
  });

  it("takes no more of a file once its yes is asked for, nor from anyone but who began it", async () => {
    const { s } = await cortexWithTask();
    const t = terminal(s);
    await t.type("boards", "export", "--all", "-o", "all.boards");
    const bytes = readFileSync(join(t.home, "all.boards"));
    expect(bytes.length).toBeLessThan(MOVE_PART_BYTES);
    const send = async (path: string, init: RequestInit & { json?: unknown }, cli = t) => {
      const { json, ...rest } = init;
      const res = await cli.cli.fetch(`${s.server.url}${path}`, {
        method: "POST",
        ...rest,
        headers: {
          authorization: `Bearer ${cli.cli.env[brandEnv("KEY")]}`,
          "content-type": json === undefined ? "application/octet-stream" : "application/json",
        },
        ...(json === undefined ? {} : { body: JSON.stringify(json) }),
      });
      return { status: res.status, body: (await res.json()) as { id: string; error?: { message: string } } };
    };
    const start = () => send(COMMAND_FILES_PATH, { json: { bytes: bytes.length, name: "all.boards" } });
    const { id } = (await start()).body;
    const part = `${COMMAND_FILES_PATH}/${id}/parts/0`;
    const importing = (cli = t) =>
      send("/api/commands", { json: { command: "boards import", args: { file: id }, wait: false } }, cli);
    expect((await importing()).body.error?.message).toMatch(/haven't arrived/);
    expect((await send(part, { method: "PUT", body: bytes }, terminal(s))).status).toBe(404);
    expect((await send(`${part}?agent=codex`, { method: "PUT", body: bytes })).status).toBe(404);
    expect((await send(part, { method: "PUT", body: bytes })).status).toBe(200);
    expect((await importing(terminal(s))).status).toBe(404);
    expect((await importing()).status).toBe(200);
    // Two requests never have one file: ending one would delete what the other's yes is for.
    expect(await importing()).toMatchObject({
      status: 409,
      body: { error: { message: expect.stringContaining("another request's already") } },
    });
    expect(uploads(s)).toEqual([id]);
    expect((await send(part, { method: "PUT", body: Buffer.alloc(bytes.length) })).status).toBe(409);
    // An agent needs no yes to send one, so it can't fill the disk.
    expect([(await start()).status, (await start()).status, (await start()).status]).toEqual([201, 201, 409]);
    await answer(s);
    await vi.waitFor(async () => expect(await s.list()).toHaveLength(2), SERVER_WAIT);
  });

  it("keeps room for what the others are still sending, whoever they are", async () => {
    let free = 1000;
    const s = await boardsServer({ signIn: LOCAL_SIGN_IN }, { freeSpace: () => free });
    const start = async (bytes: number) => {
      const t = terminal(s);
      const headers = { authorization: `Bearer ${t.cli.env[brandEnv("KEY")]}`, "content-type": "application/json" };
      const body = JSON.stringify({ bytes, name: "big.boards" });
      return (await t.cli.fetch(`${s.server.url}${COMMAND_FILES_PATH}`, { method: "POST", headers, body })).status;
    };
    // Each needs three times its size, and none of it is taken yet.
    expect([await start(200), await start(200), await start(100)]).toEqual([201, 409, 201]);
    free = 899;
    expect(await start(2)).toBe(409);
  });

  it("imports nothing once the disk has filled up while it waited", async () => {
    let free = Number.MAX_SAFE_INTEGER;
    const s = await boardsServer({ signIn: LOCAL_SIGN_IN }, { freeSpace: () => free });
    const t = terminal(s);
    await t.type("boards", "export", "--all", "-o", "all.boards");
    const adding = t.type("boards", "import", "all.boards");
    await vi.waitFor(() => expect(s.host.commands.waiting()).toHaveLength(1), SERVER_WAIT);
    free = 10;
    await answer(s);
    expect(await adding).toMatchObject({ exit: 1, said: expect.stringContaining("too little disk space") });
    expect(uploads(s)).toEqual([]);
    expect(await s.list()).toHaveLength(1);
  });
});

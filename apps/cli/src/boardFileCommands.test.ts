import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  ACTIVE_COMMAND_LIMITS,
  AGENT_HARNESSES,
  brandEnv,
  commandAnswerPath,
  COMMAND_FILES_PATH,
  MOVE_PART_BYTES,
} from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { boardsServer, stopServers, type BoardsServer } from "../../server/src/test/boards.ts";
import { LOCAL_SIGN_IN } from "../../server/src/test/serverConfig.ts";
import { DISK_TEST_TIMEOUT } from "../../server/src/test/timeouts.ts";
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
  });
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

  it("has an agent's export wait, and gives the file to that agent alone", async () => {
    const { s } = await cortexWithTask();
    const t = terminal(s);
    t.cli.env[AGENT] = "11111111-1111-4111-8111-111111111111";
    const saving = t.type("boards", "export", "--all", "-o", "all.boards");
    const asked = await answer(s);
    expect((await saving).exit).toBe(0);
    expect(existsSync(join(t.home, "all.boards"))).toBe(true);

    const get = async (cli: TestCli, query = "") =>
      (
        await cli.cli.fetch(`${s.server.url}/api/commands/${asked.id}/file${query}`, {
          headers: { authorization: `Bearer ${cli.cli.env[brandEnv("KEY")]}` },
        })
      ).status;
    expect(await get(t, "?agent=claude-code")).toBe(200);
    // Another computer's agent, and the owner's own terminal, ran no such command.
    expect([await get(terminal(s), "?agent=claude-code"), await get(t)]).toEqual([404, 404]);

    // Picked up later, by its id.
    const later = await t.type("requests", "wait", asked.id, "-o", "later.boards");
    expect([later.exit, existsSync(join(t.home, "later.boards"))]).toEqual([0, true]);
  });

  it("puts only the boards the yes named in the file, whatever came since", async () => {
    const { s } = await cortexWithTask();
    const t = terminal(s);
    t.cli.env[AGENT] = "11111111-1111-4111-8111-111111111111";
    const early = t.type("boards", "export", "--all", "-o", "early.boards");
    await vi.waitFor(() => expect(s.host.commands.waiting()).toHaveLength(1));
    await s.add("Private");
    await answer(s);
    expect(await early).toMatchObject({ exit: 1, said: expect.stringContaining("changed since this was asked") });
    expect(existsSync(join(t.home, "early.boards"))).toBe(false);

    const saving = t.type("boards", "export", "--all", "-o", "both.boards");
    const asked = await answer(s);
    expect(asked.question!.facts[0]!.value).toContain("Private");
    expect((await saving).exit).toBe(0);
    await s.add("Secret");
    const later = await t.type("requests", "wait", asked.id, "-o", "later.boards");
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
    expect((await send(part, { method: "PUT", body: Buffer.alloc(bytes.length) })).status).toBe(409);
    // An agent needs no yes to send one, so it can't fill the disk.
    expect([(await start()).status, (await start()).status, (await start()).status]).toEqual([201, 201, 409]);
  });
});

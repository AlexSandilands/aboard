import { type CommandReply, type DeployKey, type RunCommandInput } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BoardHost } from "../boards/host.ts";
import { backupServer, endBackups, REPO } from "../test/backups.ts";
import { PROCESS_TEST_TIMEOUT, PROCESS_WAIT } from "../test/timeouts.ts";
import type { CommandCaller } from "./types.ts";

afterEach(endBackups);

const TERMINAL: CommandCaller = {
  agent: false,
  name: "laptop",
  requester: { kind: "client", id: null, name: "laptop" },
  deviceId: null,
};

/** Runs a command, and one that waits with the owner's yes. */
async function run(host: BoardHost, input: Partial<RunCommandInput> & { command: string }): Promise<CommandReply> {
  const { commands } = host;
  const reply = await commands.run({ args: {}, ...input }, TERMINAL);
  if (reply.run?.state !== "waiting") return reply;
  commands.answer(reply.run.id, true, { kind: "owner", id: null, name: "Phone" });
  return vi.waitFor(async () => {
    const now = await commands.look(reply.run!.id, TERMINAL);
    expect(now.run?.state).toMatch(/done|failed/);
    return now;
  }, PROCESS_WAIT);
}

describe("the backup commands", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  const restore = (host: BoardHost, args: Record<string, unknown>) =>
    host.commands.run({ command: "backup restore", args }, TERMINAL);

  /** Answers with yes, and gives how it ended. */
  const yes = async (host: BoardHost, id: string) => {
    host.commands.answer(id, true, { kind: "owner", id: null, name: "Phone" });
    return vi.waitFor(async () => {
      const { run: now } = await host.commands.look(id, TERMINAL);
      expect(now?.state).toMatch(/done|failed/);
      return now!;
    }, PROCESS_WAIT);
  };

  it("refuse after the yes what it wasn't given for: other boards since, or none to restore onto", async () => {
    const b = await backupServer();
    b.github.createRepository(REPO);
    await b.connect();
    const { host } = b.s;
    const home = await b.s.add("Home");
    const services = () => host.contexts().find((ctx) => ctx.server?.boardId === home.id)!.services;
    const project = services().projects.create({ title: "House" });
    const task = services().tasks.create({ projectId: project.id, title: "Paint" });
    await run(host, { command: "backup run" });
    services().tasks.update(task.id, { title: "Changed" }, "user");
    const remove = async (id: string) => {
      await host.archive(id);
      await host.delete(id, host.all().find((x) => x.id === id)!.name);
    };

    // With two boards, Cortex's settings stay: with one left they would go back too.
    const main = host.defaultId();
    const beside = (await restore(host, { board: "Home" })).run!;
    expect(beside.question!.body).not.toContain("settings and automations");
    await remove(main);
    expect(await yes(host, beside.id)).toMatchObject({
      state: "failed",
      error: expect.stringMatching(/settings and automations would go back .* Ask for it again/),
    });
    expect(services().tasks.detail(task.id).title).toBe("Changed");

    const alone = (await restore(host, { board: "Home" })).run!;
    expect(alone.question!.body).toContain("Cortex's settings and automations go back with it.");
    const some = (await restore(host, { board: "Home", tasks: [String(task.number)] })).run!;
    const other = await b.s.add("Other");
    expect((await yes(host, alone.id)).error).toContain("Another board was added");
    expect(services().tasks.detail(task.id).title).toBe("Changed");
    // Tasks take no settings with them.
    expect((await yes(host, some.id)).state).toBe("done");
    expect(services().tasks.detail(task.id).title).toBe("Paint");

    // It was to replace a board, and would add one.
    const gone = (await restore(host, { board: "Home" })).run!;
    await remove(home.id);
    expect((await yes(host, gone.id)).error).toContain("The board was deleted since this was asked for");
    expect((await b.s.list()).map((x) => x.id)).toEqual([other.id]);
  });

  it("put back what the question showed, only after the yes, whatever was backed up or connected since", async () => {
    const one = await backupServer();
    one.github.createRepository(REPO);
    one.github.createRepository("kay/other-backup");
    await one.connect();
    const home = await one.s.add("Home");
    const { services } = one.s.host.contexts().find((ctx) => ctx.server?.boardId === home.id)!;
    const project = services.projects.create({ title: "House" });
    const task = services.tasks.create({ projectId: project.id, title: "Paint" });
    await run(one.s.host, { command: "backup run" });

    // A task: changed, and backed up as it is now before the yes comes.
    services.tasks.update(task.id, { title: "Changed" }, "user");
    const number = String(task.number);
    const diff = await run(one.s.host, { command: "backup diff", args: { board: "Home" } });
    expect(diff.result?.text).toContain(`changed  #${number}  Paint`);
    const back = (await restore(one.s.host, { board: "Home", tasks: [number] })).run!;
    expect(back.question).toMatchObject({
      title: "Put 1 task on “Home” back from a backup?",
      facts: expect.arrayContaining([{ label: `Task #${number}`, value: "Paint" }]),
    });
    await run(one.s.host, { command: "backup run" });
    expect(services.tasks.detail(task.id).title).toBe("Changed");
    expect((await yes(one.s.host, back.id)).state).toBe("done");
    expect(services.tasks.detail(task.id).title).toBe("Paint");
    await run(one.s.host, { command: "backup run" });

    // A whole board, onto another Cortex.
    const two = await backupServer({ github: one.github });
    await two.connect();
    const { host } = two.s;
    const ask = async () =>
      (await host.commands.run({ command: "backup bring-back", args: { boards: ["Home"] } }, TERMINAL)).run!;
    const asked = await ask();
    expect(asked.question!.facts).toEqual([{ label: "Home", value: expect.stringMatching(/^1 task, saved /) }]);
    services.tasks.create({ projectId: project.id, title: "Sweep" });
    await run(one.s.host, { command: "backup run" });
    await two.run();
    expect((await yes(host, asked.id)).state).toBe("done");
    const brought = host.readable().find((x) => x.name === "Home")!;
    expect(brought.ctx.services.board.snapshot().tasks.map((t) => t.title)).toEqual(["Paint"]);

    // Another repository is connected while they wait: neither is for that one.
    await host.archive(brought.id);
    await host.delete(brought.id, "Home");
    const waiting = [await ask(), (await restore(host, { board: "Home" })).run!];
    await two.connect("kay/other-backup");
    for (const { id } of waiting) {
      expect((await yes(host, id)).error).toMatch(/Another repository was connected|has no folder home/);
    }
    expect((await two.s.list()).map((x) => x.name)).not.toContain("Home");
  });

  it("show that the record keeps only part of a long list", async () => {
    const b = await backupServer();
    b.github.createRepository(REPO);
    await b.connect();
    const { host } = b.s;
    const { services } = host.contexts()[0]!;
    const project = services.projects.create({ title: "House" });
    const all = Array.from({ length: 53 }, (_, i) => services.tasks.create({ projectId: project.id, title: `T${i}` }));
    await run(host, { command: "backup run" });
    for (const { id } of all) services.tasks.update(id, { title: "Changed" }, "user");
    const args = { board: "main", tasks: all.map((t) => String(t.number)) };
    const asked = await host.commands.run({ command: "backup restore", args }, TERMINAL);
    expect((asked.run!.args.tasks as string[]).slice(50)).toEqual(["… and 3 more"]);
    // The question is about each of them.
    const { facts } = asked.run!.question!;
    expect(facts.filter((f) => f.label.startsWith("Task "))).toEqual(
      all.map((t) => ({ label: `Task #${t.number}`, value: t.title })),
    );
    // What runs after the yes is whole.
    host.commands.answer(asked.run!.id, true, { kind: "owner", id: null, name: "Phone" });
    await vi.waitFor(() => expect(services.tasks.detail(all.at(-1)!.id).title).toBe("T52"), PROCESS_WAIT);
  });
});

describe("connecting GitHub from the terminal", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  const key = async (host: BoardHost, repository?: string) =>
    (await run(host, { command: "backup key", args: repository ? { repository } : {} })).result as {
      data: DeployKey;
      text: string;
    };
  const connect = (host: BoardHost) =>
    host.commands.run({ command: "backup connect", args: { repository: REPO } }, TERMINAL);

  it("connects with a key that can write, and disconnects, each only after a yes, and never shows the private key", async () => {
    const one = await backupServer();
    one.github.createRepository(REPO);
    await one.connect();
    await one.s.add("Home");
    await run(one.s.host, { command: "backup run" });

    const b = await backupServer({ github: one.github });
    const { host } = b.s;
    await expect(connect(host)).rejects.toThrow(`Run \`backup key ${REPO}\` first`);
    const made = await key(host, `https://github.com/${REPO}`);
    expect(made.text).toContain(made.data.publicKey);
    expect(JSON.stringify(made)).not.toContain("PRIVATE KEY");
    expect((await key(host, REPO)).data.publicKey).toBe(made.data.publicKey);
    await expect(connect(host)).rejects.toThrow("GitHub doesn't know this key yet");
    b.github.addKey(REPO, made.data.publicKey, { readOnly: true });
    await expect(connect(host)).rejects.toThrow("Allow write access");
    b.github.addKey(REPO, made.data.publicKey);

    const asked = (await connect(host)).run!;
    expect(asked).toMatchObject({
      state: "waiting",
      question: {
        title: `Back up every board to ${REPO}?`,
        facts: expect.arrayContaining([{ label: "Private", value: "yes" }]),
      },
    });
    expect((await b.view()).repository).toBeNull();
    const done = await run(host, { command: "backup connect", args: { repository: REPO } });
    expect(done.result?.text).toContain("aren't on Cortex: home, main. `backup bring-back` adds them.");
    expect((await b.view()).repository?.name).toBe(REPO);

    const leaving = (await host.commands.run({ command: "backup disconnect", args: {} }, TERMINAL)).run!;
    expect(leaving.question!.body).toContain("Nothing is backed up after that.");
    expect((await b.view()).repository?.name).toBe(REPO);
    await run(host, { command: "backup disconnect" });
    expect((await b.view()).repository).toBeNull();
    expect(one.folders()).toEqual(expect.arrayContaining(["home", "main"]));
  });

  it("says that a repository is public, and holds the yes to what was said", async () => {
    const b = await backupServer();
    const { host } = b.s;
    b.github.createRepository(REPO);
    b.github.addKey(REPO, (await key(host, REPO)).data.publicKey);
    // Private as it was asked, and public by the time of the yes.
    const asked = await connect(host);
    b.github.makePublic(REPO);
    host.commands.answer(asked.run!.id, true, { kind: "owner", id: null, name: "Phone" });
    await vi.waitFor(async () => {
      const { run: now } = await host.commands.look(asked.run!.id, TERMINAL);
      expect(now).toMatchObject({ state: "failed" });
      expect(JSON.stringify(now)).toContain("anybody could read your boards");
    }, PROCESS_WAIT);
    expect((await b.view()).repository).toBeNull();

    const { question } = (await connect(host)).run!;
    expect(question).toMatchObject({ yes: "Back up anyway" });
    expect(question!.body).toContain("anybody can read your boards");
    await run(host, { command: "backup connect", args: { repository: REPO } });
    expect((await b.view()).repository?.name).toBe(REPO);
  });
});

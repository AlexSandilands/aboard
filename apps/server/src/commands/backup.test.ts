import { BACKUPS_PATH, PROJECT_MOVES_PATH, type CommandReply, type RunCommandInput } from "@repo/contracts";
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
  it("back up, find what is gone, and put it back after a yes", async () => {
    const b = await backupServer();
    b.github.createRepository(REPO);
    await b.connect();
    const { host } = b.s;
    const board = await b.s.add("Home");
    const { services } = host.contexts().find((ctx) => ctx.server?.boardId === board.id)!;
    const project = services.projects.create({ title: "House" });
    const task = services.tasks.create({ projectId: project.id, title: "Paint the door" });

    expect((await run(host, { command: "backup run" })).result?.text).toContain(`Backed up 2 boards to`);
    expect((await run(host, { command: "backup boards" })).result?.text).toMatch(
      /^home +Home +1 task +saved .* +here$/m,
    );
    expect((await run(host, { command: "backup status" })).result?.text).toContain("just now");

    services.tasks.update(task.id, { title: "Paint the window" }, "user");
    const diff = await run(host, { command: "backup diff", args: { board: "Home" } });
    expect(diff.result?.text).toContain(`changed  #${task.number}  Paint the door`);

    const asked = await host.commands.run(
      { command: "backup restore", args: { board: "Home", tasks: [String(task.number)] } },
      TERMINAL,
    );
    expect(asked.run?.question).toMatchObject({
      title: "Put 1 task on “Home” back from a backup?",
      facts: expect.arrayContaining([{ label: "Task", value: `#${task.number} Paint the door` }]),
    });
    const restored = await run(host, {
      command: "backup restore",
      args: { board: "Home", tasks: [String(task.number)] },
    });
    expect(restored.result?.text).toBe(`Restored #${task.number}.`);
    expect(services.tasks.detail(task.id).title).toBe("Paint the door");

    await expect(run(host, { command: "backup restore", args: { board: "Home", tasks: ["99"] } })).rejects.toThrow(
      "#99: not in this backup",
    );
    const history = await run(host, { command: "backup history", args: { board: "Home" } });
    expect(history.result?.data).toMatchObject({ folder: "home", more: false });
  });

  it("bring a deleted board back, and refuse one that is here", async () => {
    const b = await backupServer();
    b.github.createRepository(REPO);
    await b.connect();
    const { host } = b.s;
    await b.s.add("Home");
    await run(host, { command: "backup run" });
    await expect(run(host, { command: "backup bring-back", args: { boards: ["home"] } })).rejects.toThrow(
      "on Cortex already",
    );
    await run(host, { command: "boards archive", args: { board: "Home" } });
    const asked = await host.commands.run({ command: "boards delete", args: { board: "Home" } }, TERMINAL);
    expect(asked.run?.question?.body).toContain("The backup keeps it");
    await run(host, { command: "boards delete", args: { board: "Home" } });
    expect((await b.s.list()).map((x) => x.name)).not.toContain("Home");

    const back = await run(host, { command: "backup bring-back", args: { boards: ["home"] } });
    expect(back.run).toMatchObject({ state: "done", answeredBy: "Phone" });
    expect((await b.s.list()).map((x) => x.name)).toContain("Home");
  });

  const restore = (host: BoardHost, args: Record<string, unknown>) =>
    host.commands.run({ command: "backup restore", args }, TERMINAL);

  it("say what comes in place of the empty board, and refuse what a yes couldn't do", async () => {
    const one = await backupServer();
    one.github.createRepository(REPO);
    await one.connect();
    await one.s.add("Home");
    await one.s.add("Old");
    await run(one.s.host, { command: "boards archive", args: { board: "Old" } });
    await run(one.s.host, { command: "backup run" });
    await expect(restore(one.s.host, { board: "Home", replaceStarter: true })).rejects.toThrow("and Home is");
    await expect(restore(one.s.host, { board: "Old" })).rejects.toThrow("`boards restore`");

    const two = await backupServer({ github: one.github });
    await two.connect();
    const { host } = two.s;
    await expect(restore(host, { board: "Home", tasks: ["1"], replaceStarter: true })).rejects.toThrow(
      "for a whole board",
    );
    await expect(restore(host, { board: "Home", commit: "abcdef1" })).rejects.toThrow("abcdef1");
    await expect(restore(host, { board: "Old", replaceStarter: true })).rejects.toThrow("An archived board");
    const beside = (await restore(host, { board: "Home" })).run!.question!;
    expect(beside.body).toContain("The boards you have don't change.");
    expect(beside.body).toContain("Sail is paused on every board");
    const inPlace = (await restore(host, { board: "Home", replaceStarter: true })).run!.question!;
    expect(inPlace.body).toContain("the empty board Cortex started with, which is deleted");

    await two.s.add("Mine");
    for (const input of [
      { command: "backup restore", args: { board: "Home", replaceStarter: true } },
      { command: "backup bring-back", args: { boards: ["Home"], replaceStarter: true } },
    ]) {
      await expect(host.commands.run(input, TERMINAL)).rejects.toThrow("no empty board to replace");
    }
  });

  it("name every board that comes back, however many", async () => {
    const one = await backupServer();
    one.github.createRepository(REPO);
    await one.connect();
    const names = Array.from({ length: 9 }, (_, i) => `Board ${i}`);
    for (const name of names) await one.s.add(name);
    await run(one.s.host, { command: "backup run" });
    const two = await backupServer({ github: one.github });
    await two.connect();
    const all = await two.s.host.commands.run({ command: "backup bring-back", args: { boards: names } }, TERMINAL);
    expect(all.run!.question!.facts.at(-1)).toEqual({ label: "1 more", value: "Board 8" });
  });

  it("ask about a board as the backup named has it, and not as the latest has", async () => {
    const one = await backupServer();
    one.github.createRepository(REPO);
    await one.connect();
    const home = await one.s.add("Home");
    const { services } = one.s.host.contexts().find((ctx) => ctx.server?.boardId === home.id)!;
    const project = services.projects.create({ title: "House" });
    services.tasks.create({ projectId: project.id, title: "Paint" });
    await run(one.s.host, { command: "backup run" });
    const history = await run(one.s.host, { command: "backup history", args: { board: "Home" } });
    const { commit } = (history.result!.data as { commits: Array<{ commit: string }> }).commits[0]!;
    services.tasks.create({ projectId: project.id, title: "Sweep" });
    services.tasks.create({ projectId: project.id, title: "Mop" });
    await run(one.s.host, { command: "backup run" });

    const two = await backupServer({ github: one.github });
    await two.connect();
    const tasks = async (args: Record<string, unknown>) =>
      (await restore(two.s.host, { board: "Home", ...args })).run!.question!.facts;
    expect(await tasks({ commit })).toContainEqual({ label: "Tasks", value: "1" });
    expect(await tasks({})).toContainEqual({ label: "Tasks", value: "3" });
  });

  it("refuse to put a task back that moved to another board, and name the board", async () => {
    const b = await backupServer();
    b.github.createRepository(REPO);
    await b.connect();
    const { host } = b.s;
    const home = await b.s.add("Home");
    const { services } = host.contexts().find((ctx) => ctx.server?.boardId === home.id)!;
    const project = services.projects.create({ title: "House" });
    const { number } = services.tasks.create({ projectId: project.id, title: "Paint" });
    await run(host, { command: "backup run" });
    await b.s.json(`/b/${home.id}${PROJECT_MOVES_PATH}`, {
      method: "POST",
      json: { projectId: project.id, to: { board: host.defaultId() }, into: null },
    });
    const diff = await run(host, { command: "backup diff", args: { board: "Home" } });
    expect(diff.result?.text).toContain(`moved  #${number}  Paint`);
    expect(diff.result?.text).not.toContain("--task");
    await expect(
      run(host, { command: "backup restore", args: { board: "Home", tasks: [String(number)] } }),
    ).rejects.toThrow(`#${number} (now on Main)`);
    const whole = await host.commands.run({ command: "backup restore", args: { board: "Home" } }, TERMINAL);
    expect(whole.run!.question!.facts).toContainEqual({
      label: "Moved away",
      value: "1 task, which this brings back as a second copy",
    });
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
    // What runs after the yes is whole.
    host.commands.answer(asked.run!.id, true, { kind: "owner", id: null, name: "Phone" });
    await vi.waitFor(() => expect(services.tasks.detail(all.at(-1)!.id).title).toBe("T52"), PROCESS_WAIT);
  });

  it("say why nothing was backed up", async () => {
    const b = await backupServer();
    b.github.createRepository(REPO);
    await b.connect();
    await b.s.request(`${BACKUPS_PATH}/repository`, { method: "DELETE" });
    await expect(run(b.s.host, { command: "backup run" })).rejects.toThrow("No GitHub repository is connected");
  });
});

import { rmSync } from "node:fs";
import { DEVICES_PATH, type AddDeviceResult, type LocalBoardChange, type Machine } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppContext } from "../app.ts";
import type { Config } from "../config.ts";
import { createConnectionFile } from "../integrations/fleet/connectionFile.ts";
import { startServer, type RunningServer } from "../server.ts";
import { writeServerFile } from "../serverFile.ts";
import { withoutProcesses } from "../test/harness.ts";
import { serverConfig } from "../test/serverConfig.ts";

// The boards on a machine's own computer (ADR 0038): the machine reports them, the server keeps the last report, and its
// owner changes them there, by that computer's rules.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

const quiet = { warn: () => {}, info: () => {} };

async function start(config: Partial<Config>): Promise<RunningServer> {
  const full = serverConfig(config);
  const server = await startServer(
    full,
    withoutProcesses({
      log: quiet,
      runnerHost: { outward: { fileCheckMs: 50, retryDelay: (failures) => (failures > 100 ? 60_000 : 100) } },
    }),
  );
  let closed = false;
  cleanups.push(async () => {
    if (!closed) await server.close();
    rmSync(full.homeDir, { recursive: true, force: true });
  });
  const close = server.close.bind(server);
  server.close = () => {
    closed = true;
    return close();
  };
  return server;
}

async function connect(server: RunningServer, runner: RunningServer): Promise<void> {
  const res = await fetch(`${server.url}${DEVICES_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "runner", name: "engine" }),
  });
  const { token } = (await res.json()) as AddDeviceResult;
  createConnectionFile((runner.ctx.config as Config).homeDir).write({
    url: server.url,
    token,
    board: { instanceId: server.ctx.instanceId, name: "board" },
  });
}

const until = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 10_000, interval: 25 });
const machinesOn = (ctx: AppContext): Machine[] => ctx.integrations.fleet.list().machines;
const names = (machine: Machine | undefined) => machine?.localBoards?.boards.map((b) => `${b.name} ${b.state}`);

/** A change as a page of the server sends it: with the server's own `Origin`, which only a browser sends. */
const change = (server: RunningServer, machineId: string, body: LocalBoardChange, page = true) =>
  fetch(`${server.url}/api/fleet/${machineId}/local-boards`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(page ? { origin: server.url } : {}) },
    body: JSON.stringify(body),
  });

describe("the boards on a machine's computer", { timeout: 30_000 }, () => {
  it("are reported by the machine, changed there by the owner, and listed as last seen once it is gone", async () => {
    const server = await start({});
    // The desktop app's board server, in a process of its own: the runner finds it by its server file.
    const desktop = await start({});
    writeServerFile(desktop.homeDir, desktop.url);
    const runner = await start({ role: "runner", boardHome: desktop.homeDir });
    await connect(server, runner);

    const own = desktop.boards!.list()[0]!;
    const machine = await until(() => {
      const [found] = machinesOn(server.ctx);
      expect(found?.connection).toBe("connected");
      expect(found?.localBoards).toMatchObject({ live: true, why: null });
      return found!;
    });
    expect(names(machine)).toEqual([`${own.name} open`]);

    const made = await change(server, machine.id, { action: "create", board: { name: "Errands", color: 2 } });
    expect(made.status).toBe(200);
    expect(names((await made.json()) as Machine)).toEqual([`${own.name} open`, "Errands open"]);
    const errands = desktop.boards!.list().find((b) => b.name === "Errands")!;

    // Only the owner: a program's request, which sends no Origin, is refused, and nothing changes there.
    const program = await change(server, machine.id, { action: "archive", boardId: errands.id }, false);
    expect(program.status).toBe(403);
    expect(desktop.boards!.list().find((b) => b.id === errands.id)?.state).toBe("open");

    await change(server, machine.id, { action: "update", boardId: errands.id, board: { name: "Chores" } });
    // That computer's own rules: an open board isn't deleted, and the name has to be typed as it is.
    const early = await change(server, machine.id, { action: "delete", boardId: errands.id, name: "Chores" });
    expect(early.status).toBe(409);
    expect(((await early.json()) as { error: { message: string } }).error.message).toMatch(/^On engine: /);
    await change(server, machine.id, { action: "archive", boardId: errands.id });
    const mistyped = await change(server, machine.id, { action: "delete", boardId: errands.id, name: "chores" });
    expect(mistyped.ok).toBe(false);
    expect(names(machinesOn(server.ctx)[0])).toEqual([`${own.name} open`, "Chores archived"]);
    const gone = await change(server, machine.id, { action: "delete", boardId: errands.id, name: "Chores" });
    expect(gone.status).toBe(200);
    expect(desktop.boards!.list().map((b) => b.id)).toEqual([own.id]);

    // The app closed: there is nothing there to change.
    await desktop.close();
    const closed = await change(server, machine.id, { action: "create", board: { name: "Later", color: 1 } });
    expect(closed.status).toBe(409);
    expect(((await closed.json()) as { error: { message: string } }).error.message).toContain(
      "No board server runs on this computer now",
    );

    // Gone: the boards it said last, which can't be changed until it is back.
    await runner.close();
    const offline = await until(() => {
      const [found] = machinesOn(server.ctx);
      expect(found?.connection).not.toBe("connected");
      return found!;
    });
    expect(names(offline)).toEqual([`${own.name} open`]);
    expect(offline.localBoards).toMatchObject({ live: false, why: expect.stringContaining("isn't connected") });
    const refused = await change(server, machine.id, { action: "create", board: { name: "Later", color: 1 } });
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: { message: string } }).error.message).toBe(
      "engine isn't connected, so nothing was changed there.",
    );
  });

  it("are those of the board server beside the runner in the machine's service, when there is one", async () => {
    const server = await start({});
    const beside = await start({});
    const runner = await start({ role: "runner" });
    runner.ctx.integrations.runnerHost.besideBoard(() => ({
      instanceIds: [beside.ctx.instanceId],
      workInFlight: () => 0,
      boards: beside.boards,
    }));
    await connect(server, runner);
    const machine = await until(() => {
      const [found] = machinesOn(server.ctx);
      expect(found?.localBoards?.live).toBe(true);
      return found!;
    });
    expect(machine.localBoards!.boards.map((b) => b.id)).toEqual([beside.boards!.defaultId()]);

    const made = await change(server, machine.id, { action: "create", board: { name: "Garden", color: 5 } });
    expect(made.status).toBe(200);
    expect(beside.boards!.list().map((b) => b.name)).toContain("Garden");

    // Lost halfway: the machine goes while it archives, so whether it did is unknown, and the answer says so.
    const garden = beside.boards!.list().find((b) => b.name === "Garden")!;
    let started!: () => void;
    const archiving = new Promise<void>((resolve) => (started = resolve));
    vi.spyOn(beside.boards!, "archive").mockImplementation(() => {
      started();
      return new Promise(() => {});
    });
    const answer = change(server, machine.id, { action: "archive", boardId: garden.id });
    await archiving;
    await runner.close();
    const lost = await answer;
    expect(lost.status).toBe(409);
    expect(((await lost.json()) as { error: { message: string } }).error.message).toMatch(
      /^Lost engine before it answered .*may or may not have made the change/,
    );
  });
});

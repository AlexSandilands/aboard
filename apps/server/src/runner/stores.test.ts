import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FLEET_PAIR_PATH, taskLabel, FLEET_STATUS_PATH, type PairMachineResult } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import type { Config } from "../config.ts";
import { startServer, type RunningServer } from "../server.ts";
import { withoutProcesses } from "../test/harness.ts";
import { serverConfig } from "../test/serverConfig.ts";

// A runner's stores (ADR 0037): one for each board of the server it works for, behind one front door.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

const quiet = { warn: () => {}, info: () => {} };
const SERVER = { instanceId: "6f1c2a3e-1b2c-4d5e-8f90-123456789abc", name: "desk" };

async function runner(config: Partial<Config> = {}): Promise<RunningServer & { config: Config }> {
  const full = serverConfig({ role: "runner", ...config });
  const server = await startServer(full, withoutProcesses({ log: quiet }));
  cleanups.push(async () => {
    await server.close();
    if (!config.homeDir) rmSync(full.homeDir, { recursive: true, force: true });
  });
  return Object.assign(server, { config: full });
}

async function paired(server: RunningServer): Promise<string> {
  const { code } = server.ctx.services.fleetAuth.createPairingCode();
  const res = await fetch(`${server.url}${FLEET_PAIR_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, board: SERVER }),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as PairMachineResult).token;
}

const call = (server: RunningServer, path: string, token?: string) =>
  fetch(`${server.url}${path}`, token ? { headers: { authorization: `Bearer ${token}` } } : {});

describe("a runner's stores", () => {
  it("gives a board's calls to its own store, made by the server's first call, and the rest to the first", async () => {
    const server = await runner();
    const token = await paired(server);
    expect(server.contexts()).toHaveLength(1);

    expect((await call(server, `/b/work1234${FLEET_STATUS_PATH}`)).status).toBe(401);
    expect((await call(server, `/b/work1234${FLEET_STATUS_PATH}`, "id.wrong")).status).toBe(401);
    expect(server.contexts()).toHaveLength(1);

    const status = await call(server, `/b/work1234${FLEET_STATUS_PATH}`, token);
    expect(status.status).toBe(200);
    const [first, store] = server.contexts();
    expect(store).toBeDefined();
    // One machine: whichever store answers, it is the same one.
    expect(store!.instanceId).toBe(first!.instanceId);
    expect(store!.config.basePath).toBe("/b/work1234");

    // The same number on two boards, each in its own store.
    first!.services.workingCopies.setNumbering("E", 0);
    store!.services.workingCopies.setNumbering("E", 0);
    const mine = first!.services.tasks.create({ title: "Mine", projectId: first!.services.projects.general().id });
    const theirs = store!.services.tasks.create({ title: "Theirs", projectId: store!.services.projects.general().id });
    expect(taskLabel(mine)).toBe(taskLabel(theirs));
    expect(() => first!.services.tasks.summary(theirs.id)).toThrow(/not found/);

    // An agent of the board's run, at the address its run was given; nothing at a board the machine has no store of.
    const read = await call(server, `/b/work1234/api/tasks/${theirs.id}`);
    expect(((await read.json()) as { title: string }).title).toBe("Theirs");
    expect((await call(server, `/b/none5678/api/tasks/${theirs.id}`)).status).toBe(404);
    expect(server.contexts()).toHaveLength(2);
  });

  it("answers an older server, which names no board, from the first store", async () => {
    const server = await runner();
    const token = await paired(server);
    const res = await call(server, FLEET_STATUS_PATH, token);
    expect(res.status).toBe(200);
    expect(server.contexts()).toHaveLength(1);
  });

  it("opens the stores it has at its next start, and the others when one can't be opened", async () => {
    const first = await runner();
    const token = await paired(first);
    await call(first, `/b/work1234${FLEET_STATUS_PATH}`, token);
    first.contexts()[1]!.services.settings.update({ machineName: "kept" });
    const { homeDir } = first.config;
    await first.close();
    // Not a database.
    mkdirSync(join(homeDir, "boards", "bad12345"), { recursive: true });
    writeFileSync(join(homeDir, "boards", "bad12345", "data.sqlite"), "not sqlite");

    const again = await runner({ homeDir });
    cleanups.push(() => rmSync(homeDir, { recursive: true, force: true }));
    expect(again.contexts()).toHaveLength(2);
    const refused = await call(again, `/b/bad12345${FLEET_STATUS_PATH}`, token);
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain("couldn't open its store");
    expect((await call(again, `/b/work1234${FLEET_STATUS_PATH}`, token)).status).toBe(200);
  });

  it("keeps what is set on the machine the same in every store, and counts the work of all of them", async () => {
    const server = await runner();
    const token = await paired(server);
    server.ctx.services.settings.update({ machineName: "engine" });
    await call(server, `/b/work1234${FLEET_STATUS_PATH}`, token);
    const store = server.contexts()[1]!;
    expect(store.services.settings.get().machineName).toBe("engine");
    server.ctx.services.settings.update({ machineName: "engine 2", t3Token: "secret" });
    expect(store.services.settings.get().machineName).toBe("engine 2");
    expect(store.services.settings.get().t3TokenSet).toBe(true);
    // One updater for the machine.
    expect(store.integrations.runnerHost.updater).toBe(server.ctx.integrations.runnerHost.updater);
    expect(store.services.fleetAuth.pairings()[0]?.board.instanceId).toBe(SERVER.instanceId);
  });
});

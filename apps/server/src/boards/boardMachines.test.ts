import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  machineListValue,
  DEVICES_PATH,
  FLEET_CHANGES_PATH,
  RUNNER_HOLD_PATH,
  RunnerHoldReply,
  SAIL_MERGE_EPIC_PRS,
  SAIL_REVIEW_PRS,
  SAIL_START_PLANNED,
  type AddDeviceResult,
  type Machine,
} from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { AppContext } from "../app.ts";
import type { Config } from "../config.ts";
import { createConnectionFile } from "../fleet/runner/connectionFile.ts";
import { startServer, type RunningServer } from "../server.ts";
import { git } from "../test/gitRepo.ts";
import { withoutProcesses } from "../test/harness.ts";
import { LOCAL_SIGN_IN, serverConfig } from "../test/serverConfig.ts";
import { machineRoom } from "../sail/capacity.ts";
import { machineAgentsFull } from "../sail/limits.ts";
import { defineAutomation } from "../sail/types.ts";
import { asOwner } from "../test/signIn.ts";
import { ownersTask, projectOnMachine } from "../test/tasks.ts";
import { asRequester } from "../services/requester.ts";
import { SERVER_DB_FILE } from "./onDisk.ts";
import type { BoardHost } from "./host.ts";
import type { Db } from "../db/database.ts";
import type { IntegrationOverrides } from "../integrations/deps.ts";
import { askedBoard, type MachineBoard } from "./boardMachines.ts";
import { ownFetch } from "../test/ownFetch.ts";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";

// The machines of a server with several boards (ADR 0038): one list, one connection, a store for each board there.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

const quiet = { warn: () => {}, info: () => {} };

/** `local` sign-in, as the Cortex on this computer has it: a page of its own needs no credential there (ADR 0041). */

/** A whole server: a runner, or else a Cortex on this computer. */
async function start(config: Partial<Config>, overrides: IntegrationOverrides = {}): Promise<RunningServer> {
  const full = serverConfig({
    ...(config.role === "runner" ? {} : { signIn: LOCAL_SIGN_IN }),
    ...config,
  });
  const server = await startServer(
    full,
    withoutProcesses({
      log: quiet,
      runnerHost: {
        outward: {
          fileCheckMs: 50,
          retryDelay: (failures) => (failures > 100 ? 60_000 : 100),
        },
      },
      ...overrides,
    }),
  );
  let closed = false;
  cleanups.push(async () => {
    if (!closed) await server.close();
    if (!config.homeDir) rmSync(full.homeDir, { recursive: true, force: true });
  });
  const close = server.close.bind(server);
  server.close = () => {
    closed = true;
    return close();
  };
  return server;
}

async function credential(board: RunningServer, name = "engine", at = ""): Promise<AddDeviceResult> {
  const res = await ownFetch(`${board.url}${at}${DEVICES_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: board.url },
    body: JSON.stringify({ kind: "runner", name }),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as AddDeviceResult;
}

const until = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 10_000, interval: 25 });
const machinesOn = (ctx: AppContext): Machine[] => ctx.integrations.fleet.list().machines;
const boardCtx = (server: RunningServer, id: string): AppContext =>
  server.boards!.readable().find((b) => b.id === id)!.ctx;
/** The runner's store of a board, by the board's id; its own first store for null. */
const storeOf = (runner: RunningServer, boardId: string | null): AppContext =>
  runner.contexts().find((ctx) => (ctx.config.basePath ?? "") === (boardId ? `/b/${boardId}` : ""))!;

const plan = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };

describe("what a machine asks", () => {
  // `ctx` is all it is read for: the board's instance id.
  const board = (id: string, instanceId: string) => ({ id, ctx: { instanceId } }) as unknown as MachineBoard;
  const [main, side] = [board("main", "i-main"), board("side", "i-side")];
  const idOf = (asked: ReturnType<typeof askedBoard>) => (asked === "gone" ? asked : asked?.id);

  it("goes to a board that runs, never to one archived while the server moves away", () => {
    const own = { boardId: null, knownAs: "i-side", own: null };
    expect(idOf(askedBoard([main, side], own))).toBe("side");
    // The board it first joined, archived or deleted: never another in its place, not even the one its credential was made on.
    expect(askedBoard([main, side], { ...own, knownAs: "i-gone", own: side })).toBe("gone");
    expect(idOf(askedBoard([main, side], { ...own, knownAs: null }))).toBe("main");
    expect(askedBoard([main], { ...own, boardId: "side" })).toBeNull();
    // Every board archived (a server move): nothing, where the connection itself still goes through one of them.
    expect(askedBoard([], { ...own, own: side })).toBeNull();
  });
});

describe("a machine of a server with several boards", { timeout: 30_000 }, () => {
  it("keeps Don't remind me on the board it was chosen on, whatever another's own report says", async () => {
    const server = await start({});
    const side = boardCtx(server, (await server.boards!.create({ name: "Side", color: 3 })).id);
    const runner = await start({ role: "runner" });
    createConnectionFile((runner.ctx.config as Config).homeDir).write({
      url: server.url,
      token: (await credential(server)).token,
      board: { instanceId: server.ctx.instanceId, name: "board" },
    });
    await until(() => expect(machinesOn(side)[0]?.connection).toBe("connected"));
    server.ctx.services.settings.update({ providers: [{ id: "codex", enabled: true, cliPath: null }] });
    // The first board was given a path that leads nowhere; the other finds the CLI on the machine's PATH.
    const says = (ctx: AppContext, found: boolean) => {
      const cli = { found, path: found ? "/usr/bin/codex" : "/opt/codex", version: null, error: null };
      const value = {
        mcpUrl: "http://127.0.0.1:4318/mcp",
        checkedAt: "",
        providers: [{ id: "codex", cli, mcp: null }],
      };
      vi.spyOn(ctx.services.fleet, "report").mockReturnValue({
        providers: { ok: true, readAt: new Date().toISOString(), value },
      } as never);
    };
    says(server.ctx, false);
    says(side, true);
    const codexOn = (ctx: AppContext) =>
      ctx.integrations.boardAccess.list()[0]!.providers.find((p) => p.provider === "codex")!;
    const { id } = machinesOn(server.ctx)[0]!;
    server.ctx.integrations.boardAccess.setQuiet(id, "codex", { trouble: "cli", quiet: true });
    for (const ctx of [server.ctx, side]) {
      ctx.bus.publish({ type: "fleet.changed" });
      ctx.integrations.boardAccess.forgetQuiet();
    }
    expect(codexOn(server.ctx)).toMatchObject({ attention: ["cli"], quiet: ["cli"] });
    expect(codexOn(side).quiet).toEqual([]);
  });

  it("starts nothing for any board while its app waits to hand it over, and goes on when that is over", async () => {
    const server = await start({});
    const side = (await server.boards!.create({ name: "Side", color: 3 })).id;
    const runner = await start({ role: "runner" });
    createConnectionFile((runner.ctx.config as Config).homeDir).write({
      url: server.url,
      token: (await credential(server)).token,
      board: { instanceId: server.ctx.instanceId, name: "board" },
    });
    const held = () => [server.ctx, boardCtx(server, side)].map((ctx) => machinesOn(ctx)[0]?.heldForUpdate);
    await until(() => expect(machinesOn(boardCtx(server, side))[0]?.connection).toBe("connected"));
    expect(held()).toEqual([false, false]);

    const hold = (method: string) => ownFetch(`${runner.url}${RUNNER_HOLD_PATH}`, { method });
    const res = await hold("PUT");
    expect(RunnerHoldReply.parse(await res.json())).toEqual({ work: 0, agents: 0, updating: false });
    // Another server would cut its own update off.
    for (const [state, updating] of [
      ["waiting", true],
      ["downloading", true],
      ["restarting", true],
      ["failed", false],
    ] as const) {
      const { updater } = runner.ctx.integrations.runnerHost;
      const asked = vi.spyOn(updater, "state").mockReturnValue({ ...updater.state(), state });
      expect(RunnerHoldReply.parse(await (await hold("PUT")).json()).updating).toBe(updating);
      asked.mockRestore();
    }
    await until(() => expect(held()).toEqual([true, true]));
    // Cortex's own hold on it, for an update, neither ends this one nor is ended by it.
    const host = server.boards as BoardHost;
    const { machines } = host.scope(host.defaultId());
    machines.holdForUpdate(machinesOn(server.ctx)[0]!.id);
    expect((await hold("DELETE")).status).toBe(204);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(held()).toEqual([true, true]);
    machines.holdForUpdate(null);
    expect(held()).toEqual([false, false]);

    // Nobody renews it: the app that asked is gone.
    runner.ctx.outward!.hold(300);
    await until(() => expect(held()).toEqual([true, true]));
    await until(() => expect(held()).toEqual([false, false]));
  });

  it("makes nothing itself while its own computer is held, and goes on when it is let go", async () => {
    let own: string | null = null;
    const due = new Set<string>();
    const made: string[] = [];
    // As Merge ready PRs: Cortex makes these itself.
    const merges = defineAutomation({
      key: SAIL_MERGE_EPIC_PRS,
      title: "Merges",
      description: "Merges.",
      needsAgent: false,
      schema: z.object({}),
      fields: [],
      defaults: {},
      check: ({ projects }) =>
        projects.flatMap(({ project }) =>
          [...due].map((key) => ({ dedupeKey: key, summary: `merge ${key}`, projectId: project.id })),
        ),
      act: (candidate) => {
        made.push(candidate.dedupeKey);
        return {};
      },
    });
    const server = await start(
      { pollers: true },
      { cortexOwnRunner: () => own, automations: [merges], sailDebounceMs: 5 },
    );
    const { sail, projects } = server.ctx.services;
    asOwner(() => projects.create({ title: "App", repository: "github.com/acme/app" }));
    asOwner(() => sail.setScope("board", null, SAIL_MERGE_EPIC_PRS, { mode: "on" }));
    const merge = (key: string) => {
      due.add(key);
      sail.touch();
    };
    const runner = await start({ role: "runner" });
    own = runner.ctx.instanceId;
    createConnectionFile((runner.ctx.config as Config).homeDir).write({
      url: server.url,
      token: (await credential(server)).token,
      board: { instanceId: server.ctx.instanceId, name: "board" },
    });
    const held = () => machinesOn(server.ctx)[0]?.heldForUpdate;
    await until(() => expect(machinesOn(server.ctx)[0]?.connection).toBe("connected"));
    merge("before");
    await until(() => expect(made).toEqual(["before"]));

    const hold = (method: string) => ownFetch(`${runner.url}${RUNNER_HOLD_PATH}`, { method });
    await hold("PUT");
    await until(() => expect(held()).toBe(true));
    merge("meanwhile");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(made).toEqual(["before"]);
    // Taken back in the app: what waited goes by itself.
    await hold("DELETE");
    await until(() => expect(made).toEqual(["before", "meanwhile"]));

    // The app that asked is gone.
    runner.ctx.outward!.hold(300);
    await until(() => expect(held()).toBe(true));
    merge("last");
    await until(() => expect(made).toEqual(["before", "meanwhile", "last"]));
    expect(held()).toBe(false);
  });

  it("keeps a board whose store on a machine has a worktree with changes that aren't committed", async () => {
    const server = await start({});
    const side = (await server.boards!.create({ name: "Side", color: 3 })).id;
    const runner = await start({ role: "runner" });
    const runnerHome = (runner.ctx.config as Config).homeDir;
    createConnectionFile(runnerHome).write({
      url: server.url,
      token: (await credential(server)).token,
      board: { instanceId: server.ctx.instanceId, name: "board" },
    });
    await until(() => expect(machinesOn(boardCtx(server, side))[0]?.connection).toBe("connected"));
    await until(() => expect(storeOf(runner, side)).toBeDefined());

    const repo = mkdtempSync(join(tmpdir(), "dirty-checkout-"));
    cleanups.push(() => rmSync(repo, { recursive: true, force: true }));
    git(repo, "init", "-q");
    git(repo, "-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "--allow-empty", "-qm", "init");
    const worktree = join(runnerHome, "boards", side, "worktrees", "sessions", "repo", "wip");
    git(repo, "worktree", "add", "-q", "-b", "wip", worktree);
    writeFileSync(join(worktree, "wip.txt"), "uncommitted");

    await server.boards!.archive(side);
    await expect(server.boards!.delete(side, "Side")).rejects.toThrow(/kept its store of the board.*aren't committed/);
    expect(existsSync(join(worktree, "wip.txt"))).toBe(true);
    expect(server.boards!.list().map((b) => b.id)).toContain(side);

    rmSync(join(worktree, "wip.txt"));
    await server.boards!.delete(side, "Side");
    expect(server.boards!.list().map((b) => b.id)).not.toContain(side);
    expect(existsSync(join(runnerHome, "boards", side))).toBe(false);
  });

  it("works for every board over one connection, each with a store of its own there", async () => {
    const server = await start({});
    const home = server.boards!.defaultId();
    const side = (await server.boards!.create({ name: "Side", color: 3 })).id;
    const runner = await start({ role: "runner" });
    createConnectionFile((runner.ctx.config as Config).homeDir).write({
      url: server.url,
      token: (await credential(server)).token,
      board: { instanceId: server.ctx.instanceId, name: "board" },
    });

    const main = boardCtx(server, home);
    const other = boardCtx(server, side);
    const machine = await until(() => {
      const [found] = machinesOn(main);
      expect(found?.connection).toBe("connected");
      return found!;
    });
    // The same machine, by the same id, which the other board reaches over the same connection.
    await until(() =>
      expect(machinesOn(other)[0]).toMatchObject({
        id: machine.id,
        connection: "connected",
      }),
    );
    expect(server.boards!.readable().map((b) => b.ctx.services.fleet.list().length)).toEqual([1, 1]);

    const handOver = async (ctx: AppContext, title: string) => {
      const project = ctx.services.projects.create({ title: "Errands" });
      const task = asOwner(() => ctx.services.tasks.create({ projectId: project.id, title, plan }));
      await ctx.integrations.fleetSync.handOver(task.id, machine.id, "user");
      return task;
    };
    const ours = await handOver(main, "For the home board");
    const theirs = await handOver(other, "For the side board");

    // Each runs there for its own board alone, and nothing of either is kept there (ADR 0042).
    expect(main.services.holds.get(ours.id)?.machineId).toBe(machine.id);
    expect(other.services.holds.get(theirs.id)?.machineId).toBe(machine.id);
    expect(main.services.holds.get(theirs.id)).toBeNull();
    // Both numbered the same way, which only the board each is of tells apart.
    expect(ours.number).toBe(theirs.number);
    const sides = await until(() => {
      const found = storeOf(runner, side);
      expect(found).toBeDefined();
      return found;
    });
    const first = storeOf(runner, null);
    for (const store of [first, sides]) {
      for (const task of [ours, theirs]) expect(() => store.services.tasks.summary(task.id)).toThrow("not found");
    }

    // What each store says reaches its own board, and no other.
    const say = (store: AppContext, title: string) =>
      store.services.notifications.notify({
        kind: "sail_failed",
        taskId: null,
        title,
        body: "",
        dedupeKey: title,
      });
    say(first, "Home board's run failed");
    say(sides, "Side board's run failed");
    const inbox = (ctx: AppContext) => ctx.services.notifications.list().items.map((n) => n.title);
    for (const ctx of [main, other]) await ctx.integrations.fleetSync.pump(machine.id);
    await until(() => expect(inbox(main)).toEqual(["Home board's run failed"]));
    await until(() => expect(inbox(other)).toEqual(["Side board's run failed"]));
  });

  it("has the agents at work for all of them, however they run, told to every board as they start and stop", async () => {
    const server = await start({});
    const side = (await server.boards!.create({ name: "Side", color: 3 })).id;
    const runner = await start({ role: "runner" });
    createConnectionFile((runner.ctx.config as Config).homeDir).write({
      url: server.url,
      token: (await credential(server)).token,
      board: { instanceId: server.ctx.instanceId, name: "board" },
    });
    const boards = [server.ctx, boardCtx(server, side)] as const;
    const [main, other] = boards;
    // What the pollers would start, which a test server has none of.
    for (const ctx of boards) ctx.integrations.fleet.start();
    for (const ctx of boards) await until(() => expect(machinesOn(ctx)[0]?.agentsAtWork).toBe(0));
    const machine = machinesOn(main)[0]!;
    const ref = { id: machine.instanceId, name: machine.name };
    const held = (ctx: AppContext, title: string) => {
      const project = ctx.services.projects.create({ title });
      const task = asOwner(() => ctx.services.tasks.create({ projectId: project.id, title, plan }));
      ctx.services.holds.place(task.id, machine.id, "user");
      return task.id;
    };
    const mine = held(main, "Mine");
    const theirs = held(other, "Theirs");
    const say = (ctx: AppContext, link: { id: string }, status: "working" | "busy" | "idle", inApp = false) =>
      ctx.services.links.setSnapshot(link.id, status === "working" ? { title: "T", status } : { status, inApp }, {
        readAt: ctx.services.links.readStamp(),
      });
    const counts = () => boards.map((ctx) => machinesOn(ctx)[0]?.agentsAtWork);
    const heard = boards.map((ctx) => {
      const events: string[] = [];
      cleanups.push(ctx.bus.subscribe((event) => events.push(event.type)));
      return () => events.splice(0).filter((type) => type === "fleet.changed").length;
    });

    // The user's own thread, with the session its agent linked beside it: one agent, on both boards' maps.
    const thread = main.services.links.add(
      mine,
      { t3Thread: { environmentId: "e", threadId: "t", machine: ref } },
      "user",
    );
    const own = main.services.links.add(
      mine,
      { agentSession: { harness: "claude-code", sessionId: randomUUID(), cwd: "/w", machine: ref } },
      "claude-code",
    );
    say(main, thread, "working");
    say(main, own, "busy", true);
    expect(counts()).toEqual([1, 1]);
    for (const told of heard) await until(() => expect(told()).toBeGreaterThan(0));

    const session = other.services.links.add(
      theirs,
      { agentSession: { harness: "codex", sessionId: randomUUID(), cwd: "/w", machine: ref } },
      "user",
    );
    say(other, session, "busy");
    expect(counts()).toEqual([2, 2]);
    // What its update waits for is still its runs alone.
    expect(machinesOn(main)[0]?.runsInFlight).toBe(0);

    say(other, session, "idle");
    expect(counts()).toEqual([1, 1]);
    main.services.tasks.update(mine, { archived: true }, "user");
    expect(counts()).toEqual([0, 0]);

    // A headless run no session is known of: only the machine's own word counts it, which each board keeps for itself.
    // Long before their next checks, both boards have it as it starts and as it ends.
    const going = vi.spyOn(runner.ctx.integrations.runnerHost.jobs, "agents").mockReturnValue(1);
    const run = main.services.sail.record({
      automation: SAIL_REVIEW_PRS,
      candidate: { dedupeKey: "headless", summary: "review", projectId: main.services.projects.list()[0]!.id },
      dryRun: false,
      sentTo: { id: machine.id, name: machine.name },
    })!;
    main.services.sail.start(run.id);
    await until(() => expect(counts()).toEqual([1, 1]));
    going.mockReturnValue(0);
    main.services.sail.finish(run.id, { status: "succeeded" });
    await until(() => expect(counts()).toEqual([0, 0]));

    // An operation's agent, which is no run of any board: the board that sent it tells the others.
    going.mockReturnValue(1);
    main.integrations.fleet.agentsChanged([machine.id]);
    await until(() => expect(counts()).toEqual([1, 1]));
    going.mockReturnValue(0);
    other.integrations.fleet.agentsChanged([machine.id]);
    await until(() => expect(counts()).toEqual([0, 0]));

    // The machine answers from one count of each store's runs, never their list or the settings beside it.
    await until(() => expect(storeOf(runner, side)).toBeDefined());
    const stores = [null, side].map((id) => storeOf(runner, id).services.sail);
    const counted = stores.map((sail) => vi.spyOn(sail, "activeCount"));
    const read = stores.map((sail) => vi.spyOn(sail, "status"));
    // All in one turn, so nothing else reads beside it.
    runner.ctx.integrations.runnerHost.machineInFlight();
    for (const spy of counted) expect(spy).toHaveBeenCalledTimes(1);
    for (const spy of read) expect(spy).not.toHaveBeenCalled();
    // A board's read of the machine's log, which does read the settings, can end beside one check, but not beside each.
    await until(async () => {
      for (const spy of [...counted, ...read]) spy.mockClear();
      await main.integrations.fleet.refresh(machine.id);
      expect(counted[0]).toHaveBeenCalled();
      for (const spy of read) expect(spy).not.toHaveBeenCalled();
    });

    // However many machines there are, the other boards are asked once for all of them.
    for (const name of ["one", "two", "three"]) {
      main.services.fleet.add({ instanceId: randomUUID(), name, routes: [{ kind: "socket", deviceId: name }] });
    }
    const asked = vi.spyOn(other.integrations.fleet, "agents");
    expect(machinesOn(main)).toHaveLength(4);
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it("is followed to its new connection by a board that had tried the old one", async () => {
    // Without the pollers, as a sandbox runs: each board's link starts the first time it is asked for.
    const server = await start({ pollers: false });
    const side = (await server.boards!.create({ name: "Side", color: 3 })).id;
    const runner = await start({ role: "runner" });
    const machine = server.ctx.services.fleet.add({
      instanceId: runner.ctx.instanceId,
      name: "engine",
      routes: [{ kind: "socket", deviceId: "gone" }],
    });
    const boards = [server.ctx, boardCtx(server, side)];
    for (const { integrations } of boards) {
      await integrations.fleet.request(machine.id, "/fleet/status").catch(() => {});
      await until(() =>
        expect(integrations.fleet.list().machines[0]).toMatchObject({
          connection: "unreachable",
          error: expect.stringContaining("revoked"),
        }),
      );
    }
    createConnectionFile((runner.ctx.config as Config).homeDir).write({
      url: server.url,
      token: (await credential(server)).token,
      board: { instanceId: server.ctx.instanceId, name: "board" },
    });
    for (const ctx of boards) await until(() => expect(machinesOn(ctx)[0]?.connection).toBe("connected"));
  });

  it("is online on the Devices list of every board, an archived one too, by the one connection they share", async () => {
    const server = await start({});
    const home = server.boards!.defaultId();
    const side = (await server.boards!.create({ name: "Side", color: 3 })).id;
    const runner = await start({ role: "runner" });
    const made = await credential(server);
    createConnectionFile((runner.ctx.config as Config).homeDir).write({
      url: server.url,
      token: made.token,
      board: { instanceId: server.ctx.instanceId, name: "board" },
    });
    const machine = await until(() => {
      const [found] = machinesOn(boardCtx(server, side));
      expect(found?.connection).toBe("connected");
      return found!;
    });
    await server.boards!.archive(side);
    // Its own view of the machine stops with it; the server's connection doesn't.
    const listed = async (at: string) => {
      const res = await ownFetch(`${server.url}${at}${DEVICES_PATH}`, { headers: { origin: server.url } });
      expect(res.status).toBe(200);
      const { devices } = (await res.json()) as { devices: Array<{ id: string; machine: unknown }> };
      return devices.find((d) => d.id === made.device.id)?.machine;
    };
    for (const at of ["", `/b/${home}`, `/b/${side}`]) {
      expect(await listed(at)).toMatchObject({ id: machine.id, name: machine.name, online: true });
    }
    await runner.close();
    await until(async () => expect(await listed(`/b/${side}`)).toMatchObject({ online: false }));
  });

  it("runs every board's projects while it is the only one, and those of a board that opens then", async () => {
    const server = await start({});
    const side = (await server.boards!.create({ name: "Side", color: 3 })).id;
    const boards = () => [server.ctx, boardCtx(server, side)];
    const make = (title: string) =>
      boards().map(({ services }) => services.projects.create({ title, repository: `github.com/acme/${title}` }).id);
    const runOn = (ids: string[]) => boards().map(({ services }, i) => services.projects.get(ids[i]!).runOn);
    const connect = (name: string) =>
      asOwner(() =>
        server.ctx.services.fleet.add({
          instanceId: randomUUID(),
          name,
          routes: [{ kind: "socket", deviceId: name }],
        }),
      ).id;

    const app = make("app");
    expect(runOn(app)).toEqual([null, null]);
    const engine = connect("engine");
    expect(runOn(app)).toEqual([engine, engine]);

    // A second moves nothing, and nothing is chosen for a project made or a board opened with two to choose from.
    const studio = connect("studio");
    const later = make("later");
    expect(runOn(app)).toEqual([engine, engine]);
    expect(runOn(later)).toEqual([null, null]);
    await server.boards!.archive(side);
    await server.boards!.restore(side);
    expect(runOn(later)).toEqual([null, null]);

    // Back to one, which left while a board was archived: that board follows as it opens.
    await server.boards!.archive(side);
    asOwner(() => server.ctx.services.fleet.remove(engine));
    expect(server.ctx.services.projects.get(later[0]!).runOn).toBe(studio);
    await server.boards!.restore(side);
    expect(runOn(app)).toEqual([studio, studio]);
    expect(runOn(later)).toEqual([studio, studio]);
  });

  it("is removed from every board when one removes it, which gives its tasks back there too", async () => {
    const server = await start({});
    const home = server.boards!.defaultId();
    const side = (await server.boards!.create({ name: "Side", color: 3 })).id;
    const runner = await start({ role: "runner" });
    createConnectionFile((runner.ctx.config as Config).homeDir).write({
      url: server.url,
      token: (await credential(server)).token,
      board: { instanceId: server.ctx.instanceId, name: "board" },
    });
    const main = boardCtx(server, home);
    const other = boardCtx(server, side);
    const machine = await until(() => {
      const [found] = machinesOn(other);
      expect(found?.connection).toBe("connected");
      return found!;
    });
    const project = other.services.projects.create({ title: "Errands" });
    const task = asOwner(() =>
      other.services.tasks.create({
        projectId: project.id,
        title: "Held there",
        plan,
      }),
    );
    await other.integrations.fleetSync.handOver(task.id, machine.id, "user");
    expect(other.services.holds.forMachine(machine.id)).toHaveLength(1);

    await main.integrations.fleet.remove(machine.id);
    expect(machinesOn(main)).toEqual([]);
    expect(machinesOn(other)).toEqual([]);
    expect(other.services.holds.forMachine(machine.id)).toEqual([]);
    expect(server.boards!.readable().every((b) => b.ctx.services.fleet.list().length === 0)).toBe(true);
  });

  it("takes a new install in a wiped machine's place on every board, each keeping there what the old one held for it", async () => {
    const server = await start({});
    const home = server.boards!.defaultId();
    const side = (await server.boards!.create({ name: "Side", color: 3 })).id;
    const main = boardCtx(server, home);
    const other = boardCtx(server, side);
    const connect = async (name: string, board: AppContext, at: string) => {
      const runner = await start({ role: "runner" });
      createConnectionFile((runner.ctx.config as Config).homeDir).write({
        url: server.url,
        token: (await credential(server, name, at)).token,
        board: { instanceId: board.instanceId, name: "board" },
      });
      const machine = await until(() => {
        const found = machinesOn(main).find((m) => m.name === name);
        expect(found?.connection).toBe("connected");
        return found!;
      });
      return { runner, machine };
    };
    const old = await connect("engine", main, "");
    const project = other.services.projects.create({ title: "Errands" });
    const task = asOwner(() =>
      other.services.tasks.create({
        projectId: project.id,
        title: "Held there",
        plan,
      }),
    );
    await other.integrations.fleetSync.handOver(task.id, old.machine.id, "user");
    await old.runner.close();
    // The new install joins with the side board, so knows the server by that one.
    const fresh = await connect("engine 2", other, `/b/${side}`);
    main.services.disconnects.disconnected(old.machine.id);
    const { instanceId } = main.services.fleet.get(fresh.machine.id);
    // The other board has lists that name the new install, which only the first board is asked to replace.
    const spare = main.services.fleet.add({
      instanceId: randomUUID(),
      name: "spare",
      routes: [{ kind: "socket", deviceId: "spare" }],
    });
    const errands = other.services.projects.create({ title: "Lists", repository: "github.com/acme/lists" });
    const only = (id: string) => machineListValue("only", [id, spare.id]);
    const listed = asOwner(() => {
      other.services.projects.update(errands.id, { runOn: machineListValue("except", [fresh.machine.id]) });
      const made = other.services.tasks.create({ projectId: errands.id, title: "Listed", plan });
      return other.services.tasks.setRunOn(made.id, only(fresh.machine.id), "user");
    });

    // Sessions on the old install, of an epic and of the task held there.
    const epic = asOwner(() => other.services.tasks.createEpic({ projectId: project.id, title: "Epic" }, [], "user"));
    const sessions = [epic.id, task.id].map((id, i) => {
      const at = { id: old.machine.instanceId, name: "engine" };
      const sessionId = `6f0c1d2e-3a4b-4c5d-8e9f-0a1b2c3d4e5${i}`;
      const agentSession = { harness: "claude-code" as const, sessionId, cwd: "/w", machine: at };
      const link = other.services.links.add(id, { agentSession }, "claude");
      other.services.links.setSnapshot(link.id, { status: "busy", inApp: false });
      return link.id;
    });

    // An archived board hears of it once it is opened again.
    const shelf = (await server.boards!.create({ name: "Shelf", color: 4 })).id;
    const shelved = boardCtx(server, shelf).services.projects.create({
      title: "Old",
      repository: "github.com/acme/old",
    });
    asOwner(() =>
      boardCtx(server, shelf).services.projects.update(shelved.id, {
        runOn: machineListValue("except", [fresh.machine.id]),
      }),
    );
    await server.boards!.archive(shelf);

    // Each has a colour of its own from when it joined.
    const { machines: listOf } = (server.boards as BoardHost).store;
    const { color } = main.integrations.fleet.update(old.machine.id, { color: 300 });
    expect(color).toBe(300);
    expect(new Set([fresh.machine.id, spare.id, old.machine.id].map((id) => listOf.color(id))).size).toBe(3);

    const readAt = new Date(Date.now() - 60_000).toISOString();
    const said = { ok: false as const, readAt, error: "as the old install said" };
    other.services.fleet.storeReport(old.machine.id, { providers: said });
    main.integrations.fleet.replace(old.machine.id, { id: fresh.machine.id, instanceId }, "user");
    // What the old install said of its agent CLIs goes with it, on every board.
    expect(other.services.fleet.report(old.machine.id)).toEqual({});
    // The place keeps the colour it had, on every board.
    expect(machinesOn(main).find((m) => m.id === old.machine.id)?.color).toBe(300);
    expect(machinesOn(other).find((m) => m.id === old.machine.id)?.color).toBe(300);
    // The side board has the old record, now of the new install, and what the old install held for it still runs there:
    // the new install has the machine's id, and nothing of the task was kept on the old one (ADR 0042).
    expect(other.services.fleet.list().map((m) => [m.id, m.instanceId])).toEqual([
      [old.machine.id, instanceId],
      [spare.id, spare.instanceId],
    ]);
    // Nothing reads those sessions again, so none is left saying that it works.
    for (const id of sessions) expect(other.services.links.get(id)).toMatchObject({ snapshot: { status: "unknown" } });
    expect(other.services.projects.get(errands.id).runOn).toBe(machineListValue("except", [old.machine.id]));
    expect(other.services.tasks.summary(listed.id)).toMatchObject({
      runOn: only(old.machine.id),
      gate: { needed: false },
    });
    await server.boards!.restore(shelf);
    expect(boardCtx(server, shelf).services.projects.get(shelved.id).runOn).toBe(
      machineListValue("except", [old.machine.id]),
    );
    expect(other.services.holds.forMachine(old.machine.id)).toMatchObject([{ taskId: task.id }]);
    expect(other.services.tasks.detail(task.id).events.map((e) => e.type)).toContain("machine_replaced");
    // It is called as the side board's, as it joined: the home board's calls name the home board's store.
    const list = new DatabaseSync(join((server.ctx.config as Config).homeDir, SERVER_DB_FILE), { readOnly: true });
    const row = list.prepare("SELECT known_as FROM machines WHERE id = ?").get(old.machine.id) as { known_as: string };
    list.close();
    expect(row.known_as).toBe(other.instanceId);
    await until(() =>
      expect(machinesOn(main)[0]).toMatchObject({
        id: old.machine.id,
        connection: "connected",
      }),
    );
  });

  it("takes no new work from any board while switched off, keeps what it holds, and is on for every board again", async () => {
    const server = await start({});
    const home = server.boards!.defaultId();
    const side = (await server.boards!.create({ name: "Side", color: 3 })).id;
    const runner = await start({ role: "runner" });
    createConnectionFile((runner.ctx.config as Config).homeDir).write({
      url: server.url,
      token: (await credential(server)).token,
      board: { instanceId: server.ctx.instanceId, name: "board" },
    });
    const other = boardCtx(server, side);
    const machine = await until(() => {
      const [found] = machinesOn(other);
      expect(found?.connection).toBe("connected");
      return found!;
    });
    const project = other.services.projects.create({ title: "Errands" });
    const held = asOwner(() =>
      other.services.tasks.create({
        projectId: project.id,
        title: "Held there",
        plan,
      }),
    );
    await other.integrations.fleetSync.handOver(held.id, machine.id, "user");

    expect(other.integrations.fleet.update(machine.id, { takesWork: "no" }).takesWork).toBe("no");
    // The machine's, for every board: the home board says the same.
    expect(machinesOn(boardCtx(server, home))[0]?.takesWork).toBe("no");
    for (const ctx of [other, boardCtx(server, home)]) {
      expect(ctx.integrations.fleet.waitFor(machine.id, null)?.reason).toBe("not-taking-work");
    }
    const next = asOwner(() =>
      other.services.tasks.create({
        projectId: project.id,
        title: "Not for it",
        plan,
      }),
    );
    await expect(other.integrations.fleetSync.handOver(next.id, machine.id, "user")).rejects.toThrow(
      "doesn't take new work",
    );
    // What it holds stays its own until it gives it back.
    expect(other.services.holds.get(held.id)?.machineId).toBe(machine.id);

    // Between the two, it takes what it is picked for, on every board.
    expect(other.integrations.fleet.update(machine.id, { takesWork: "picked" }).takesWork).toBe("picked");
    expect(machinesOn(boardCtx(server, home))[0]?.takesWork).toBe("picked");
    expect((server.boards as BoardHost).store.machines.setting(machine.id, "takesWork")).toBe("picked");
    await other.integrations.fleetSync.handOver(next.id, machine.id, "user");
    expect(other.services.holds.get(next.id)?.machineId).toBe(machine.id);

    // Off, it takes nothing from a board made since either.
    other.integrations.fleet.update(machine.id, { takesWork: "no" });
    const third = (await server.boards!.create({ name: "Third", color: 5 })).id;
    await until(() =>
      expect(machinesOn(boardCtx(server, third))[0]).toMatchObject({
        id: machine.id,
        takesWork: "no",
      }),
    );
  });

  it("gives a machine the next colour no other has, which stays its own until the owner picks another", async () => {
    const server = await start({});
    const main = boardCtx(server, server.boards!.defaultId());
    const other = boardCtx(server, (await server.boards!.create({ name: "Side", color: 3 })).id);
    const joins = (name: string) =>
      main.services.fleet.add({ instanceId: randomUUID(), name, routes: [{ kind: "socket", deviceId: name }] }).id;
    const colorOn = (ctx: AppContext, id: string) => machinesOn(ctx).find((m) => m.id === id)?.color;
    const before = machinesOn(main).map((m) => m.color);
    const [engine, bridge] = [joins("engine"), joins("bridge")];
    const first = colorOn(main, engine);
    expect(first).toEqual(expect.any(Number));
    expect(before).not.toContain(first);
    expect(colorOn(main, bridge)).not.toBe(first);

    // Connecting again with a new credential, a rename: the same machine, in its colour.
    main.services.fleet.update(engine, { name: "Engine", routes: [{ kind: "socket", deviceId: "engine-again" }] });
    expect(colorOn(main, engine)).toBe(first);

    // The machine's, so set on one board it is so on every other, and two may share one.
    other.integrations.fleet.update(bridge, { color: first! });
    expect([colorOn(main, bridge), colorOn(other, bridge), colorOn(other, engine)]).toEqual([first, first, first]);

    // One that is removed leaves its colour to the next.
    main.services.fleet.remove(engine);
    main.integrations.fleet.update(bridge, { color: 300 });
    expect(colorOn(main, joins("studio"))).toBe(first);
    expect(() => server.ctx.server!.machines.switches.setColor("not-listed", 25)).toThrow(
      "isn't on the server's list of machines",
    );
  });

  it("shares its session history or not for every board, and each board tells its store there", async () => {
    const server = await start({});
    const home = server.boards!.defaultId();
    const side = (await server.boards!.create({ name: "Side", color: 3 })).id;
    const runner = await start({ role: "runner" });
    createConnectionFile((runner.ctx.config as Config).homeDir).write({
      url: server.url,
      token: (await credential(server)).token,
      board: { instanceId: server.ctx.instanceId, name: "board" },
    });
    const main = boardCtx(server, home);
    const other = boardCtx(server, side);
    const machine = await until(() => {
      const [found] = machinesOn(main);
      expect(found?.connection).toBe("connected");
      return found!;
    });
    await until(() => expect(machinesOn(other)[0]?.connection).toBe("connected"));
    expect(machine.shareSessions).toBe(true);

    expect(other.integrations.fleet.update(machine.id, { shareSessions: false }).shareSessions).toBe(false);
    // The machine's, so the home board says the same, kept in the server's list.
    expect(machinesOn(main)[0]?.shareSessions).toBe(false);
    expect((server.boards as BoardHost).store.machines.setting(machine.id, "shareSessions")).toBe(false);
    // Each board sends it with its settings, and the store of each keeps it.
    for (const ctx of [main, other]) await ctx.integrations.remoteWork.syncSettings(machine.id);
    await until(() => {
      expect(storeOf(runner, null)?.services.workingCopies.sessionsShared()).toBe(false);
      expect(storeOf(runner, side)?.services.workingCopies.sessionsShared()).toBe(false);
    });

    main.integrations.fleet.update(machine.id, { shareSessions: true });
    expect(machinesOn(other)[0]?.shareSessions).toBe(true);
    await main.integrations.remoteWork.syncSettings(machine.id);
    await until(() => expect(storeOf(runner, null)?.services.workingCopies.sessionsShared()).toBe(true));
    // A machine that isn't on the server's list can't be switched: answering as if it were would leave it sharing.
    expect(() => server.ctx.server!.machines.switches.set("not-listed", "shareSessions", false)).toThrow(
      "isn't on the server's list of machines",
    );
  });

  it("is sent what one board changes for every board with the others' work too", async () => {
    const server = await start({});
    const home = server.boards!.defaultId();
    const side = (await server.boards!.create({ name: "Side", color: 3 })).id;
    const runner = await start({ role: "runner" });
    createConnectionFile((runner.ctx.config as Config).homeDir).write({
      url: server.url,
      token: (await credential(server)).token,
      board: { instanceId: server.ctx.instanceId, name: "board" },
    });
    const [main, other] = [boardCtx(server, home), boardCtx(server, side)];
    const machine = await until(() => {
      const [found] = machinesOn(main);
      expect(found?.connection).toBe("connected");
      expect(machinesOn(other)[0]?.connection).toBe("connected");
      return found!;
    });
    other.services.settings.update({ reviewMaxRounds: 7 });
    for (const ctx of [main, other]) await ctx.integrations.remoteWork.syncSettings(machine.id);
    await until(() => {
      for (const board of [null, side]) {
        expect(storeOf(runner, board)?.services.settings.get().reviewMaxRounds).toBe(7);
      }
    });
  });

  it("takes its tasks back when their board is archived, and drops its store of a board that is deleted", async () => {
    const server = await start({});
    const side = (await server.boards!.create({ name: "Side", color: 3 })).id;
    const spare = (await server.boards!.create({ name: "Spare", color: 4 })).id;
    const runner = await start({ role: "runner" });
    createConnectionFile((runner.ctx.config as Config).homeDir).write({
      url: server.url,
      token: (await credential(server)).token,
      board: { instanceId: server.ctx.instanceId, name: "board" },
    });
    const machine = await until(() => {
      const [found] = machinesOn(boardCtx(server, side));
      expect(found?.connection).toBe("connected");
      return found!;
    });
    const handOver = async (boardId: string, title: string) => {
      const ctx = boardCtx(server, boardId);
      const project = ctx.services.projects.create({ title: "Errands" });
      const task = asOwner(() => ctx.services.tasks.create({ projectId: project.id, title, plan }));
      await ctx.integrations.fleetSync.handOver(task.id, machine.id, "user");
      return task;
    };
    const held = await handOver(side, "Held there");
    const storeFolder = join((runner.ctx.config as Config).homeDir, "boards", side);
    // Opened once the board reaches it there, not by the hand-over, which sends nothing (ADR 0042).
    await until(() => expect(existsSync(storeFolder)).toBe(true));

    await server.boards!.archive(side);
    // Back on the board, and nothing of it left there.
    const archived = boardCtx(server, side);
    expect(archived.services.holds.get(held.id)).toBeNull();

    await server.boards!.delete(side, "Side");
    await until(() => expect(existsSync(storeFolder)).toBe(false));
    expect(runner.contexts().some((ctx) => ctx.config.basePath === `/b/${side}`)).toBe(false);

    // One whose machine can't be reached keeps its tasks, and says which machine has them.
    await handOver(spare, "Held while away");
    await runner.close();
    await until(() => expect(machinesOn(boardCtx(server, spare))[0]?.connection).not.toBe("connected"));
    await expect(server.boards!.archive(spare)).rejects.toThrow(`${machine.name} holds tasks of "Spare"`);
  });

  it("goes on routing its agents' calls to the other boards once the board it first joined is archived", async () => {
    const server = await start({});
    const home = server.boards!.defaultId();
    const side = (await server.boards!.create({ name: "Side", color: 3 })).id;
    const runner = await start({ role: "runner" });
    createConnectionFile((runner.ctx.config as Config).homeDir).write({
      url: server.url,
      token: (await credential(server)).token,
      board: { instanceId: server.ctx.instanceId, name: "board" },
    });
    const other = boardCtx(server, side);
    await until(() => expect(machinesOn(other)[0]?.connection).toBe("connected"));
    await until(() => expect(storeOf(runner, side)).toBeDefined());
    const project = other.services.projects.create({ title: "Errands" });
    const task = asOwner(() => other.services.tasks.create({ projectId: project.id, title: "Side task", plan }));
    const tool = async (name: string, args: Record<string, unknown>) => {
      const res = await ownFetch(`${runner.url}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } }),
      });
      return JSON.stringify(await res.json());
    };
    await server.boards!.archive(home);
    for (const ref of [task.id, `#${task.number}`]) {
      const got = await tool("get_task", { task: ref });
      expect(got).not.toContain("CONFLICT");
      expect(got).toContain("Side task");
    }
  });

  it("archives and moves a board with a machine connected, saving its uptime and logging no failure", async () => {
    const lines: string[] = [];
    const log = { warn: (line: string) => lines.push(line), info: (line: string) => lines.push(line) };
    const server = await start({}, { log, fleet: { contact: { lookEveryMs: 10 }, retryMs: 20, pollWaitMs: 200 } });
    const host = server.boards as BoardHost;
    const [archived, moved, movedToo] = await Promise.all(
      ["Archived", "Moved", "Moved too"].map(async (name) => (await host.create({ name, color: 3 })).id),
    );
    const runner = await start({ role: "runner" });
    createConnectionFile((runner.ctx.config as Config).homeDir).write({
      url: server.url,
      token: (await credential(server)).token,
      board: { instanceId: server.ctx.instanceId, name: "board" },
    });
    const all = [archived!, moved!, movedToo!];
    for (const id of all) {
      await until(() => expect(machinesOn(boardCtx(server, id))[0]?.connection).toBe("connected"));
      await until(() => expect(storeOf(runner, id)).toBeDefined());
    }
    // Time watched since the machine was heard from, which only memory has: it is written down every 5 minutes.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const uptime = (id: string) =>
      (boardCtx(server, id) as AppContext & { db: Db }).db
        .prepare("SELECT sum(online_ms) AS online FROM machine_uptime")
        .get() as { online: number | null };
    for (const id of all) expect(uptime(id).online).toBeNull();

    // Each board's read of the machine's log, held open until it fails below.
    const home = host.defaultId();
    const reads: Array<(error: Error) => void> = [];
    for (const id of [home, ...all]) {
      const reading = new Promise<never>((_, reject) => reads.push(reject));
      const { fleet } = boardCtx(server, id).integrations;
      const request = fleet.request.bind(fleet);
      const asked = vi.fn<() => void>();
      // One read goes through first: a board that couldn't read the log yet has said so, and says it only once.
      let read = false;
      vi.spyOn(fleet, "request").mockImplementation(async (machineId, path, ...rest) => {
        if (!path.startsWith(FLEET_CHANGES_PATH)) return request(machineId, path, ...rest);
        if (!read) {
          const answer = await request(machineId, path, ...rest);
          read = true;
          return answer;
        }
        asked();
        return reading;
      });
      await until(() => expect(asked).toHaveBeenCalled());
    }
    lines.length = 0;
    await host.archive(archived!);
    await host.moving.leaveAll([moved!, movedToo!], { to: "http://cortex.test" }, () => {});
    for (const fail of reads) fail(new Error("the connection closed"));

    const failures = () => lines.filter((line) => /couldn't|can't|archived, so/.test(line));
    // The board that still runs says so; the others have nothing left to read.
    await until(() => expect(failures()).not.toEqual([]));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(failures()).toEqual([
      expect.stringMatching(/^\[fleet\] can't read .*'s log, retrying with backoff: the connection closed$/),
    ]);
    for (const id of all) expect(uptime(id).online).toBeGreaterThan(0);
  });

  it("goes on routing task numbers to the boards that run once another board is archived", async () => {
    const server = await start({});
    const home = server.boards!.defaultId();
    const side = (await server.boards!.create({ name: "Side", color: 3 })).id;
    const runner = await start({ role: "runner" });
    createConnectionFile((runner.ctx.config as Config).homeDir).write({
      url: server.url,
      token: (await credential(server)).token,
      board: { instanceId: server.ctx.instanceId, name: "board" },
    });
    const main = boardCtx(server, home);
    await until(() => expect(machinesOn(boardCtx(server, side))[0]?.connection).toBe("connected"));
    await until(() => expect(storeOf(runner, side)).toBeDefined());
    const project = main.services.projects.create({ title: "Errands" });
    const task = asOwner(() => main.services.tasks.create({ projectId: project.id, title: "Home task", plan }));
    await server.boards!.archive(side);
    // The machine keeps its store of the archived board, which has no tasks to find: the number is the home board's.
    expect(storeOf(runner, side)).toBeDefined();
    const res = await ownFetch(`${runner.url}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "get_task", arguments: { task: `#${task.number}` } },
      }),
    });
    const got = JSON.stringify(await res.json());
    expect(got).not.toContain("CONFLICT");
    expect(got).toContain("Home task");
  });

  it("goes on for the other boards while one can't be opened", async () => {
    const config = serverConfig();
    cleanups.push(() => rmSync(config.homeDir, { recursive: true, force: true }));
    let server = await start({
      homeDir: config.homeDir,
      dbPath: config.dbPath,
    });
    const home = server.boards!.defaultId();
    const side = (await server.boards!.create({ name: "Side", color: 3 })).id;
    await server.close();
    writeFileSync(join(config.homeDir, "boards", side, "data.sqlite"), "not a database");

    server = await start({ homeDir: config.homeDir, dbPath: config.dbPath });
    expect(server.boards!.list().find((b) => b.id === side)?.state).toBe("failed");
    const runner = await start({ role: "runner" });
    createConnectionFile((runner.ctx.config as Config).homeDir).write({
      url: server.url,
      token: (await credential(server)).token,
      board: { instanceId: server.ctx.instanceId, name: "board" },
    });
    await until(() => expect(machinesOn(boardCtx(server, home))[0]?.connection).toBe("connected"));
  });

  it("has one set of limits for every board, its own or those of Agent controls", async () => {
    const server = await start({});
    const home = server.boards!.defaultId();
    const side = (await server.boards!.create({ name: "Side", color: 3 })).id;
    const runner = await start({ role: "runner" });
    createConnectionFile((runner.ctx.config as Config).homeDir).write({
      url: server.url,
      token: (await credential(server)).token,
      board: { instanceId: server.ctx.instanceId, name: "board" },
    });
    const main = boardCtx(server, home);
    const other = boardCtx(server, side);
    const machine = await until(() => {
      const [found] = machinesOn(other);
      expect(found?.connection).toBe("connected");
      return found!;
    });

    // Until it has its own, the default board's.
    main.services.sail.updateEngine({ maxConcurrent: 2 });
    expect(other.services.sail.machineLimits(machine.id)).toMatchObject({
      own: false,
      limits: { maxConcurrent: 2 },
    });

    // Set on one board, they are the machine's on every board.
    main.services.sail.setMachineLimits(machine.id, { maxConcurrent: 3 });
    expect(other.services.sail.machineLimits(machine.id)).toMatchObject({
      own: true,
      limits: { maxConcurrent: 3 },
    });

    // The machine is told them as what each board's runs go by, and as the machine's for all of them.
    const config = other.services.sail.machineConfig(machine.id);
    expect(config.engine).toMatchObject({ maxConcurrent: 3 });
    expect(config.machineTotals).toMatchObject({ maxConcurrent: 3 });

    // What is set for it no longer follows Agent controls.
    main.services.sail.updateEngine({ maxConcurrent: 4 });
    expect(other.services.sail.machineLimits(machine.id)).toMatchObject({ own: true, limits: { maxConcurrent: 3 } });

    // Without a number of its own it follows Agent controls again, and what is changed there.
    expect(main.services.sail.setMachineLimits(machine.id, { reset: true }).own).toBe(false);
    main.services.sail.updateEngine({ maxConcurrent: 5 });
    expect(other.services.sail.machineLimits(machine.id)).toMatchObject({ own: false, limits: { maxConcurrent: 5 } });
  });

  it("fills its limit for all boards with any board's work, and a board that wants more waits its turn", async () => {
    const server = await start({});
    const home = server.boards!.defaultId();
    const side = (await server.boards!.create({ name: "Side", color: 3 })).id;
    const runner = await start({ role: "runner" });
    createConnectionFile((runner.ctx.config as Config).homeDir).write({
      url: server.url,
      token: (await credential(server)).token,
      board: { instanceId: server.ctx.instanceId, name: "board" },
    });
    const main = boardCtx(server, home).services;
    const other = boardCtx(server, side).services;
    const machine = await until(() => {
      const [found] = machinesOn(boardCtx(server, side));
      expect(found?.connection).toBe("connected");
      return found!;
    });
    main.sail.setMachineLimits(machine.id, { maxConcurrent: 2 });
    const at = new Date();

    // What the machine's own Sail runs for a board, as the board read it from the machine's log.
    const runOn = (services: typeof main, key: string) => {
      const task = services.tasks.create({
        projectId: services.projects.general().id,
        title: key,
      });
      const run = services.sail.record({
        automation: "review_prs",
        candidate: { dedupeKey: key, summary: "review", taskId: task.id },
        dryRun: false,
      })!;
      services.sail.keepFromMachine(
        {
          ...run,
          id: randomUUID(),
          status: "running",
          startedAt: at.toISOString(),
        },
        { id: machine.id, name: machine.name },
      );
      services.sail.finish(run.id, {
        status: "skipped",
        summary: "on the machine",
      });
    };

    expect(machineRoom(other, machine.id, at)).toBe(2);
    runOn(main, "one");
    expect(other.sail.machineShareOn(machine.id, at)).toMatchObject({ active: 1 });
    expect(machineRoom(other, machine.id, at)).toBe(1);
    expect(machineAgentsFull(other, machine.id, at)).toBe(false);
    runOn(main, "two");
    // The main board's two fill it, though the side board has none there.
    expect(machineRoom(other, machine.id, at)).toBe(0);
    expect(machineAgentsFull(other, machine.id, at)).toBe(true);

    other.sail.setMachineLimits(machine.id, { maxConcurrent: 4 });
    expect(machineRoom(other, machine.id, at)).toBe(2);
    runOn(other, "three");
    // Three of its four are taken, whichever board took them.
    expect(machineRoom(other, machine.id, at)).toBe(1);
    expect(machineRoom(main, machine.id, at)).toBe(1);
    expect(machineAgentsFull(main, machine.id, at)).toBe(false);

    // With no number of its own it takes the default of five. While the side board has a task waiting for it, the main
    // one stops at its half, rounded up, and leaves the rest.
    other.sail.setMachineLimits(machine.id, { reset: true });
    expect(machineRoom(main, machine.id, at)).toBe(2);
    other.sail.setScope("board", null, SAIL_START_PLANNED, { mode: "on" });
    const waiting = projectOnMachine(other, machine.id, "Side app", "github.com/acme/side");
    ownersTask(other, { projectId: waiting.id, title: "Next", plan, sail: true });
    expect(machineRoom(main, machine.id, at)).toBe(1);
    expect(machineRoom(other, machine.id, at)).toBe(2);
    runOn(main, "four");
    expect(machineRoom(main, machine.id, at)).toBe(0);
    expect(machineAgentsFull(main, machine.id, at)).toBe(true);
    expect(machineRoom(other, machine.id, at)).toBe(1);
  });
});

describe("a machine's trust lowered on a server with several boards (M40)", { timeout: 30_000 }, () => {
  /** Two boards, Main and Side, each with an unstarted task a machine at Full approved by making it. */
  async function twoBoards() {
    const server = await start({});
    const home = server.boards!.defaultId();
    const side = (await server.boards!.create({ name: "Side", color: 3 })).id;
    const runner = await start({ role: "runner" });
    const added = await credential(server);
    createConnectionFile((runner.ctx.config as Config).homeDir).write({
      url: server.url,
      token: added.token,
      board: { instanceId: server.ctx.instanceId, name: "board" },
    });
    const main = boardCtx(server, home);
    const other = boardCtx(server, side);
    const machine = await until(() => {
      const [found] = machinesOn(main);
      expect(found?.connection).toBe("connected");
      return found!;
    });
    await until(() => expect(machinesOn(other)[0]).toMatchObject({ id: machine.id, connection: "connected" }));

    const put = (trust: string) =>
      ownFetch(`${server.url}/b/${side}/api/fleet/${machine.id}/trust`, {
        method: "PUT",
        headers: { origin: server.url, "content-type": "application/json" },
        body: JSON.stringify({ trust }),
      });
    expect((await put("full")).status).toBe(200);
    const make = ({ services }: AppContext, title: string) => {
      const project = services.projects.create({ title });
      return asRequester(services.machineTrust.requester(services.fleet.get(machine.id)), () =>
        services.tasks.create({ title, projectId: project.id, plan }),
      );
    };
    const a = make(main, "A");
    const b = make(other, "B");
    expect(a.gate?.approval?.how).toBe("trusted");
    const approved = (ctx: AppContext, id: string) => {
      try {
        ctx.services.approvals.assertApproved(id);
        return true;
      } catch {
        return false;
      }
    };
    return { server, home, side, main, other, put, make, a, b, approved, deviceId: added.device.id };
  }

  it("is withdrawn on every board, an archived one once it is restored, and setting it again sweeps again", async () => {
    const { server, home, other, put, a, b, approved } = await twoBoards();
    await server.boards!.archive(home);
    expect((await put("ask")).status).toBe(200);
    expect(approved(other, b.id)).toBe(false);
    expect((await put("ask")).status).toBe(200);
    await server.boards!.restore(home);
    expect(approved(boardCtx(server, home), a.id)).toBe(false);
  });

  it("is told to the pages of the other boards too, as it changes", async () => {
    const { main, put } = await twoBoards();
    // Its own rounds would tell it as well, within half a minute.
    main.integrations.fleet.stop();
    const told: string[] = [];
    main.bus.subscribe((event) => {
      if (event.type === "fleet.changed") told.push(main.integrations.fleet.list().machines[0]!.trust);
    });
    expect((await put("ask")).status).toBe(200);
    expect(told).toEqual(["ask"]);
    // Set to what it is, there is nothing to tell.
    expect((await put("ask")).status).toBe(200);
    expect(told).toEqual(["ask"]);
  });

  it("stays withdrawn on an archived board when the owner raises the level again before restoring it", async () => {
    const { server, home, put, a } = await twoBoards();
    await server.boards!.archive(home);
    expect((await put("ask")).status).toBe(200);
    expect((await put("full")).status).toBe(200);
    await server.boards!.restore(home);
    // ADR 0046: a lower level cancels the approval; raising it again approves nothing after the fact.
    expect(() => boardCtx(server, home).services.approvals.assertApproved(a.id)).toThrow(/approv/i);
  });

  it("stays withdrawn on a task restored from the Trash, after a lowering or a revoke (R4)", async () => {
    const { server, main, put, make, a, approved, deviceId } = await twoBoards();
    const c = make(main, "C");
    const actor = "user";
    main.services.tasks.delete([a.id], {}, actor);
    expect((await put("ask")).status).toBe(200);
    expect((await put("full")).status).toBe(200);
    main.services.tasks.restore([a.id], actor);
    expect(approved(main, a.id)).toBe(false);

    main.services.tasks.delete([c.id], {}, actor);
    const res = await ownFetch(`${server.url}${DEVICES_PATH}/${deviceId}`, {
      method: "DELETE",
      headers: { origin: server.url },
    });
    expect(res.status).toBe(204);
    main.services.tasks.restore([c.id], actor);
    expect(approved(main, c.id)).toBe(false);
  });

  it.each(["lowered", "revoked"] as const)(
    "stays withdrawn on a task or a board restored from a backup, after it was %s (R1)",
    async (change) => {
      const { server, main, put, make, approved, deviceId } = await twoBoards();
      const task = make(main, "Kept");
      const owners = asOwner(() => main.services.tasks.create({ title: "Mine", projectId: task.projectId, plan }));
      const dump = main.services.backup.dump();
      const revoke = () =>
        ownFetch(`${server.url}${DEVICES_PATH}/${deviceId}`, { method: "DELETE", headers: { origin: server.url } });
      const statuses =
        change === "lowered" ? [(await put("ask")).status, (await put("full")).status] : [(await revoke()).status];
      expect(statuses).toEqual(change === "lowered" ? [200, 200] : [204]);
      expect(approved(main, task.id)).toBe(false);

      // No sweep, nor a restart, in between: the restore checks it itself.
      asOwner(() => main.services.backup.restoreTask(dump, task.number, { force: true, actor: "user" }));
      expect(approved(main, task.id)).toBe(false);
      asOwner(() => main.services.backup.restoreBoard(dump, { attachmentsFrom: null }));
      expect(approved(main, task.id)).toBe(false);
      // The owner's own approval is no machine's trust, and stays.
      expect(approved(main, owners.id)).toBe(true);
    },
  );

  it("orders lowerings and approvals as they happened, not by the clock: a tie, and a clock set back (R5)", async () => {
    const { server, home, main, put, make, a, approved } = await twoBoards();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      // The clock stands still: a lowering, a raise and a new approval in the same millisecond.
      expect((await put("ask")).status).toBe(200);
      expect((await put("full")).status).toBe(200);
      const fresh = make(main, "Fresh");
      expect((await put("full")).status).toBe(200);
      expect(approved(main, fresh.id)).toBe(true);
      expect(approved(main, a.id)).toBe(false);

      // An approval, then the clock goes back a minute before the level is lowered and raised again.
      const later = make(main, "Later");
      await server.boards!.archive(home);
      vi.setSystemTime(Date.now() - 60_000);
      expect((await put("ask")).status).toBe(200);
      expect((await put("full")).status).toBe(200);
      await server.boards!.restore(home);
      expect(approved(boardCtx(server, home), later.id)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("is withdrawn on every board when its credential is revoked with an archived board first", async () => {
    const { server, home, other, b, a, approved, deviceId } = await twoBoards();
    await server.boards!.archive(home);
    const res = await ownFetch(`${server.url}${DEVICES_PATH}/${deviceId}`, {
      method: "DELETE",
      headers: { origin: server.url },
    });
    expect(res.status).toBe(204);
    expect(approved(other, b.id)).toBe(false);
    await server.boards!.restore(home);
    expect(approved(boardCtx(server, home), a.id)).toBe(false);
  });
});

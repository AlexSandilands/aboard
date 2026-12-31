import { randomUUID } from "node:crypto";
import { StatementSync } from "node:sqlite";
import { ANY_MACHINE, MACHINE_PROTOCOL_VERSION, type MachineDescriptor } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { contextOf } from "../test/backups.ts";
import { createBoardAndRunner } from "../test/boardAndRunner.ts";
import { boardsServer, stopServers } from "../test/boards.ts";
import { LOCAL_SIGN_IN } from "../test/serverConfig.ts";
import { asOwner } from "../test/signIn.ts";

// What many machines cost Cortex (docs/features/fleet.md#many-machines): an event of one of them has every open page
// read what the board shows of all of them, so that work may grow with their number, never with its square.

const PLAN = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };

/** What a page with the board and the Cortex page open reads for `fleet.changed`. */
const READS = [
  "/api/fleet",
  "/api/machine-picks",
  "/api/sail/places",
  "/api/fleet/providers",
  "/api/fleet/board-access",
  "/api/setup",
];

let stop = () => {};
afterEach(async () => {
  stop();
  stop = () => {};
  vi.restoreAllMocks();
  await stopServers();
});

/** A board with `count` connected machines and 12 Planned tasks on Any machine. */
async function boardWith(count: number) {
  const pair = await createBoardAndRunner({ boardRole: "cortex" });
  stop = pair.stop;
  const { board } = pair;
  for (let n = 1; n < count; n += 1) await pair.addRunner(`machine ${n}`);
  const project = asOwner(() => board.services.projects.create({ title: "App", repository: "github.com/acme/app" }));
  asOwner(() => board.services.projects.update(project.id, { runOn: ANY_MACHINE }));
  const tasks = Array.from(
    { length: 12 },
    (_, n) => asOwner(() => board.services.tasks.create({ projectId: project.id, title: `Task ${n}`, plan: PLAN })).id,
  );
  return { ...pair, tasks };
}

/** How many statements the database runs for `work`. */
async function statements(work: () => Promise<void>): Promise<number> {
  const spies = (["all", "get", "run"] as const).map((method) => vi.spyOn(StatementSync.prototype, method));
  await work();
  const count = spies.reduce((sum, spy) => sum + spy.mock.calls.length, 0);
  for (const spy of spies) spy.mockRestore();
  return count;
}

/** How many rows the database answers `work` with: what a list costs, which is one statement however long it is. */
async function rowsRead(work: () => Promise<void>): Promise<number> {
  const [all, get] = [vi.spyOn(StatementSync.prototype, "all"), vi.spyOn(StatementSync.prototype, "get")];
  await work();
  const lists = all.mock.results.reduce((sum, { value }) => sum + (value as unknown[]).length, 0);
  const rows = lists + get.mock.calls.length;
  all.mockRestore();
  get.mockRestore();
  return rows;
}

/** A server that keeps its machines in a list for all its boards, with `count` that joined and aren't connected. */
async function serverWith(count: number) {
  const server = await boardsServer({ signIn: LOCAL_SIGN_IN });
  const [first] = await server.list();
  const { services, integrations } = contextOf(server, first!);
  const devices = Array.from({ length: count }, (_, n) => {
    const { device } = asOwner(() => services.devices.add({ kind: "runner", name: `machine ${n}` }));
    integrations.fleet.joined(device, {
      instanceId: randomUUID(),
      name: `machine ${n}`,
      protocolVersion: MACHINE_PROTOCOL_VERSION,
    } as MachineDescriptor);
    return device.id;
  });
  const project = asOwner(() => services.projects.create({ title: "App", repository: "github.com/acme/app" }));
  asOwner(() => services.projects.update(project.id, { runOn: ANY_MACHINE }));
  const plan = (n: number) =>
    asOwner(() => services.tasks.create({ projectId: project.id, title: `Task ${n}`, plan: PLAN }));
  return { server, services, integrations, devices, plan };
}

const quiet = () => new Promise((resolve) => setTimeout(resolve, 200));

describe("many machines", () => {
  it("cost an event of one of them no more than their number", async () => {
    const costs: Array<Record<string, number>> = [];
    for (const count of [10, 50]) {
      const { board } = await boardWith(count);
      const cost: Record<string, number> = {};
      const read = async (path: string) => {
        const answer = await board.request(path);
        expect([path, answer.status]).toEqual([path, 200]);
        await answer.text();
      };
      // Its machines' loops as on a board that runs: each listens to the event too. What it sets off at once is counted,
      // which nothing else can come between.
      board.integrations.fleetSync.start();
      cost.event = await statements(async () => board.bus.publish({ type: "fleet.changed" }));
      board.integrations.fleetSync.stop();
      await quiet();
      for (const path of READS) await read(path);
      for (const path of READS) cost[path] = await statements(() => read(path));
      costs.push(cost);
      stop();
    }
    const [few, many] = costs as [Record<string, number>, Record<string, number>];
    for (const [what, cost] of Object.entries(few)) {
      expect(many[what], `${what} with 50 machines, next to ${cost} statements with 10`).toBeLessThanOrEqual(
        5 * cost + 50,
      );
    }
  }, 60_000);

  it("read no list of them for one that only checks in", async () => {
    const costs: number[] = [];
    for (const count of [5, 25]) {
      const { board } = await boardWith(count);
      const { fleet } = board.integrations;
      const machines = board.services.fleet.list();
      const round = async () => {
        for (const { id, routes } of machines) {
          await fleet.check(id);
          fleet.heartbeat(routes.flatMap((route) => (route.kind === "socket" ? [route.deviceId] : []))[0]!);
        }
      };
      // What is new of them the first time is told, and what nothing changes after that is read once.
      await round();
      await quiet();
      await round();
      costs.push((await rowsRead(round)) / count);
      stop();
    }
    const [few, many] = costs as [number, number];
    // For each machine, whatever their number.
    expect(many, `rows for each of 25 machines, next to ${few} for each of 5`).toBeLessThanOrEqual(few + 2);
  }, 60_000);

  it("read no list of the server's machines for a heartbeat", async () => {
    const costs: number[] = [];
    for (const count of [5, 25]) {
      const { integrations, devices } = await serverWith(count);
      const round = async () => devices.forEach((id) => integrations.fleet.heartbeat(id));
      await round();
      costs.push((await rowsRead(round)) / count);
      await stopServers();
    }
    const [few, many] = costs as [number, number];
    expect(many, `rows for each of 25 machines, next to ${few} for each of 5`).toBeLessThanOrEqual(few + 2);
  }, 60_000);

  it("add nothing to what one more task costs the picks of a request", async () => {
    const costs: number[] = [];
    for (const count of [5, 25]) {
      const { server, services, integrations, plan } = await serverWith(count);
      const [first] = services.fleet.list();
      integrations.fleet.update(first!.id, { takesWork: "picked" });
      const read = async (tasks: number) => {
        const { picks } = await server.json<{ picks: Record<string, unknown> }>("/api/machine-picks");
        expect(Object.keys(picks)).toHaveLength(tasks);
      };
      const settings = vi.spyOn(services.fleet, "takesWork");
      const cost = async (tasks: number) => {
        await read(tasks);
        settings.mockClear();
        return { statements: await statements(() => read(tasks)), settings: settings.mock.calls.length };
      };
      for (let n = 0; n < 4; n += 1) plan(n);
      const few = await cost(4);
      for (let n = 4; n < 24; n += 1) plan(n);
      const many = await cost(24);
      expect(many.settings, "times a machine was asked what it takes").toBe(few.settings);
      costs.push((many.statements - few.statements) / 20);
      await stopServers();
    }
    const [few, many] = costs as [number, number];
    expect(many, `statements for one more task with 25 machines, next to ${few} with 5`).toBeLessThanOrEqual(few + 1);
  }, 60_000);

  it("answers every Planned task's pick in one request, as each task's own", async () => {
    const { board, tasks } = await boardWith(3);
    const { picks } = (await (await board.request("/api/machine-picks")).json()) as {
      picks: Record<string, { by: string; pick: unknown }>;
    };
    expect(Object.keys(picks).toSorted()).toEqual(tasks.toSorted());
    for (const id of tasks) {
      const { pick } = (await (await board.request(`/api/tasks/${id}/machine-pick`)).json()) as { pick: unknown };
      expect(picks[id]).toEqual({ by: ANY_MACHINE, pick });
    }
  });
});

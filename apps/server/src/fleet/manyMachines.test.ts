import { StatementSync } from "node:sqlite";
import { ANY_MACHINE } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBoardAndRunner } from "../test/boardAndRunner.ts";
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
afterEach(() => {
  stop();
  vi.restoreAllMocks();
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

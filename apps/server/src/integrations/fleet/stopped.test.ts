import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";

const quiet = { info() {}, warn() {} };
const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

describe("a board's machines once the board stops (archived, or closed)", () => {
  it("aren't connected to again by a round of their log that was on its way", async () => {
    const pair = await createBoardAndRunner({ runner: { log: quiet } });
    stops.push(pair.stop);
    const { board, net, machine } = pair;
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let paused = false;
    net.answering = async (path) => {
      if (path.endsWith("/settings") && !paused) {
        paused = true;
        await held;
      }
    };
    board.services.settings.update({ providers: [{ id: "claude-code", enabled: true, cliPath: null }] });
    const round = pair.sync().catch(() => {});
    await vi.waitFor(() => expect(paused).toBe(true));
    board.integrations.fleet.stop();
    board.integrations.fleetSync.stop();
    const stopped = board.integrations.fleet.list().machines.find((m) => m.id === machine.id)?.connection;
    release();
    await round;
    await sleep(50);
    expect(stopped).not.toBe("connected");
    expect(board.integrations.fleet.list().machines.find((m) => m.id === machine.id)?.connection).toBe(stopped);
    await expect(board.integrations.fleet.request(machine.id, "/fleet/changes")).rejects.toThrow(
      "This board has stopped",
    );
  });
});

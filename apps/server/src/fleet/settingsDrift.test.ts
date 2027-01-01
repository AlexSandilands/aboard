import { afterEach, describe, expect, it } from "vitest";
import { createBoardAndRunner } from "../test/boardAndRunner.ts";

const quiet = { info() {}, warn() {} };
const enabled = [{ id: "claude-code" as const, enabled: true, cliPath: null }];
const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

describe("a machine's settings after its CLI path changes", () => {
  it("are sent again when an answer was lost and the path set back, so the machine runs the path the board shows", async () => {
    const pair = await createBoardAndRunner({
      runner: {
        log: quiet,
        providerProbes: {
          resolve: (cmd: string) => (cmd.endsWith("claude") ? "/opt/claude" : null),
          version: async () => "1.0.0",
          readFile: () => null,
          claudeMcp: async () => "",
        },
      },
    });
    stops.push(pair.stop);
    const { board, runner, net, machine } = pair;
    const s = board.services;
    s.settings.update({ providers: enabled });
    const set = (path: string) => s.fleet.setCliPath(machine.id, "claude-code", path);
    set("/old/claude");
    await pair.sync();
    set("/new/claude");
    net.loseAnswers = 1;
    await board.integrations.remoteWork.syncSettings(machine.id).catch(() => {});
    set("/old/claude");
    await pair.link(true);
    await pair.sync();
    await pair.sync();
    expect(runner.services.settings.get().providers.find((p) => p.id === "claude-code")?.cliPath).toBe("/old/claude");
  });
});

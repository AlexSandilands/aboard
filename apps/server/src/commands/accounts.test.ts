import { afterEach, describe, expect, it, vi } from "vitest";
import { stopServers } from "../test/boards.ts";
import { commandLine } from "../test/commandLine.ts";

afterEach(stopServers);

const start = async () => {
  const line = await commandLine();
  const { integrations } = line.server.host.contexts()[0]!;
  const engine = line.services.fleet.add({
    instanceId: "11111111-1111-4111-8111-111111111111",
    name: "engine",
    routes: [{ kind: "socket", deviceId: line.machineId }],
  });
  return { ...line, integrations, engine };
};

describe("providers, GitHub and T3 Code", () => {
  it("disconnects GitHub only on a yes on the board, the owner's own too", async () => {
    const { own, answer, integrations } = await start();
    expect((await own("github status")).text).toContain("No GitHub App is connected.");
    expect((await own("github disconnect")).error).toBe("No GitHub App is connected");
    const app = integrations.githubApp!;
    vi.spyOn(app, "connected").mockReturnValue("ok");
    const disconnect = vi.spyOn(app, "disconnect").mockReturnValue(undefined);
    const asked = await own("github disconnect");
    expect(asked.state).toBe("waiting");
    expect(disconnect).not.toHaveBeenCalled();
    expect((await answer(asked)).state).toBe("done");
    expect(disconnect).toHaveBeenCalledOnce();
  });

  it("disconnects no other GitHub App than the one the yes was for", async () => {
    const { own, answer, integrations } = await start();
    const app = integrations.githubApp!;
    vi.spyOn(app, "connected").mockReturnValue("ok");
    vi.spyOn(app, "botLogin").mockReturnValue("acme-board[bot]");
    const connection = vi.spyOn(app, "connection").mockReturnValue("1:then");
    const disconnect = vi.spyOn(app, "disconnect").mockReturnValue(undefined);
    const asked = await own("github disconnect");
    expect(asked.run?.question?.facts).toEqual([{ label: "App", value: "acme-board" }]);
    connection.mockReturnValue("2:since");
    expect((await answer(asked)).error).toContain("Another GitHub App was connected since this was asked");
    expect(disconnect).not.toHaveBeenCalled();
  });
});

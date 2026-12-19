import { describe, expect, it } from "vitest";
import { createBridgeChannel } from "./bridgeChannel.ts";
import { CortexUnreachableError, type CortexLink } from "./cortexLink.ts";

describe("what a runner asks", () => {
  it("is refused at once while the runner isn't connected to a Cortex", async () => {
    const bridge = createBridgeChannel({ cortex: () => null });
    await expect(bridge.request("callRunTool", { runId: "r" })).rejects.toBeInstanceOf(CortexUnreachableError);
  });

  it("goes to the Cortex over its connection", async () => {
    const asked: unknown[] = [];
    const link = {
      ask: (method: string, params: unknown, timeoutMs?: number) => {
        asked.push([method, params, timeoutMs]);
        return Promise.resolve("here");
      },
    } as unknown as CortexLink;
    const bridge = createBridgeChannel({ cortex: () => link });
    await expect(bridge.request("findRunPr", { runId: "r" }, 5)).resolves.toBe("here");
    expect(asked).toEqual([["findRunPr", { runId: "r" }, 5]]);
  });
});

describe("the change log's wait", () => {
  it("ends when the log grows", async () => {
    const bridge = createBridgeChannel({ cortex: () => null });
    const waiting = bridge.wait(60_000);
    bridge.wake();
    await expect(waiting).resolves.toBeUndefined();
  });
});

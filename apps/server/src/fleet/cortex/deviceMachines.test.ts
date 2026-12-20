import type { DeviceMachine } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { serverMachines } from "./deviceMachines.ts";

const row = (online: boolean, lastSeenAt: string | null, name = "engine"): Map<string, DeviceMachine> =>
  new Map([["dev-1", { id: "m-1", name, online, lastSeenAt }]]);

describe("the machines Devices lists", () => {
  // Each board keeps a row of its own for a machine, which goes stale on a board that last heard of it earlier.
  const main = row(true, "2026-12-01T05:29:32Z");
  const personal = row(false, "2026-12-01T05:28:44Z");
  const archived = row(false, "2026-11-01T00:00:00Z", "old name");

  it("takes whether a machine is online from its one connection, whichever board wrote last", () => {
    for (const boards of [
      [main, personal, archived],
      [personal, main, archived],
    ]) {
      expect(serverMachines(boards, () => true).get("dev-1")).toEqual({
        id: "m-1",
        name: "engine",
        online: true,
        lastSeenAt: "2026-12-01T05:29:32Z",
      });
      expect(serverMachines(boards, () => false).get("dev-1")?.online).toBe(false);
    }
  });

  it("names a machine as a running board does, not an archived one", () => {
    expect(serverMachines([personal, archived], () => false).get("dev-1")?.name).toBe("engine");
  });
});

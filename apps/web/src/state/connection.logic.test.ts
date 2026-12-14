import { describe, expect, it } from "vitest";
import { nextPhase, reconnectDelay, type ConnectionEvent, type ConnectionPhase } from "./connection.logic";

const after = (...events: ConnectionEvent[]) => events.reduce<ConnectionPhase>(nextPhase, "opening");

describe("nextPhase", () => {
  it("says nothing of a board that never opened", () => {
    expect(after("lost", "grace-over")).toBe("opening");
    expect(after("network-lost")).toBe("opening");
  });

  it("goes offline only once the grace is over", () => {
    expect(after("ready", "lost")).toBe("dropped");
    expect(after("ready", "lost", "lost")).toBe("dropped");
    expect(after("ready", "lost", "grace-over")).toBe("offline");
  });

  it("ignores a grace that ends after the stream came back", () => {
    expect(after("ready", "lost", "ready", "grace-over")).toBe("live");
  });

  it("takes the browser's word that there is no network", () => {
    expect(after("ready", "network-lost")).toBe("offline");
  });

  it("stays offline through failed tries, until updates resume", () => {
    expect(after("ready", "lost", "grace-over", "lost", "lost")).toBe("offline");
    expect(after("ready", "lost", "grace-over", "lost", "ready")).toBe("live");
  });
});

describe("reconnectDelay", () => {
  it("doubles up to five seconds", () => {
    expect([0, 1, 2, 3, 4, 20].map(reconnectDelay)).toEqual([500, 1000, 2000, 4000, 5000, 5000]);
  });
});

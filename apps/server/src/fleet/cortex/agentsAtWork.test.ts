import { JUST_STARTED_MS, type BoardEvent } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EventBus } from "../../bus.ts";
import type { Services } from "../../services/types.ts";
import { createBoardAgents } from "./agentsAtWork.ts";

afterEach(() => {
  vi.useRealTimers();
});

describe("a board's agents on each machine", () => {
  it("tells when an agent that was never read stops counting, which no change says", () => {
    vi.useFakeTimers({ now: new Date("2026-12-27T10:00:00Z") });
    const link = {
      kind: "agent_session",
      taskId: "t",
      url: "session",
      snapshot: null,
      createdAt: new Date().toISOString(),
    };
    const services = {
      links: { agentsOnMachines: () => [{ machineId: "engine", link }] },
      sail: { runningOnMachines: () => [] },
    } as unknown as Services;
    let publish!: (event: BoardEvent) => void;
    const bus = { subscribe: (fn: typeof publish) => ((publish = fn), () => {}) } as unknown as EventBus;
    const changed = vi.fn<(machines: Array<{ id: string; runs: boolean }>) => void>();
    const agents = createBoardAgents({ services: () => services, bus, changed });
    agents.start();
    publish({ type: "sail.changed" } as BoardEvent);
    vi.advanceTimersByTime(JUST_STARTED_MS - 1000);
    expect(changed).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2000);
    expect(changed).toHaveBeenCalledExactlyOnceWith([{ id: "engine", runs: false }]);
    vi.advanceTimersByTime(JUST_STARTED_MS * 2);
    expect(changed).toHaveBeenCalledTimes(1);
    agents.stop();
  });
});

import { MachineFrame } from "./fleetConnection.ts";
import { describe, expect, it } from "vitest";
import {
  alwaysOnFrom,
  pickMachine,
  READING_STALE_AFTER_MS,
  type MachineLoad,
  type PickCandidate,
} from "./machinePick.ts";

const GB = 1024 ** 3;

const reading = (cpuBusy: number, memoryFreeShare: number): MachineLoad => ({
  cpuBusy,
  cpus: 8,
  memoryFree: memoryFreeShare * 16 * GB,
  memoryTotal: 16 * GB,
});

const machine = (name: string, over: Partial<PickCandidate> = {}): PickCandidate => ({
  id: `id-${name}`,
  name,
  wait: null,
  freeSlots: 2,
  load: { reading: reading(0.2, 0.5), ageMs: 1_000 },
  alwaysOn: true,
  ...over,
});

const picked = (candidates: PickCandidate[]) => {
  const pick = pickMachine(candidates);
  return pick.machineId === null ? null : pick.name;
};

describe("pickMachine: who can't be picked", () => {
  it("says why there are none to pick from, in the caller's words when it has some", () => {
    expect(pickMachine([])).toMatchObject({ machineId: null, reason: "no machine works for this board yet" });
    expect(pickMachine([], "none is left")).toMatchObject({ machineId: null, reason: "none is left" });
  });

  it("skips a machine that can't take a task now, with its reason", () => {
    const pick = pickMachine([machine("devbox", { wait: { detail: "devbox is offline" } }), machine("laptop")]);
    expect(pick.machineId).toBe("id-laptop");
  });

  it("skips one with no free slot", () => {
    expect(picked([machine("devbox", { freeSlots: 0 }), machine("laptop", { freeSlots: 1 })])).toBe("laptop");
  });

  it("skips a processor 95% busy or more, and keeps one just under", () => {
    const busy = machine("devbox", { freeSlots: 5, load: { reading: reading(0.95, 0.5), ageMs: 0 } });
    expect(picked([busy, machine("laptop")])).toBe("laptop");
    const under = machine("devbox", { freeSlots: 5, load: { reading: reading(0.94, 0.5), ageMs: 0 } });
    expect(picked([under, machine("laptop")])).toBe("devbox");
  });

  it("skips 5% of memory free or less, and keeps one just over", () => {
    const low = machine("devbox", { freeSlots: 5, load: { reading: reading(0.1, 0.05), ageMs: 0 } });
    expect(picked([low, machine("laptop")])).toBe("laptop");
    const over = machine("devbox", { freeSlots: 5, load: { reading: reading(0.1, 0.06), ageMs: 0 } });
    expect(picked([over, machine("laptop")])).toBe("devbox");
  });

  it("doesn't skip a machine for a stale reading", () => {
    const stale = { reading: reading(0.99, 0.01), ageMs: READING_STALE_AFTER_MS + 1 };
    expect(picked([machine("devbox", { load: stale })])).toBe("devbox");
  });

  it("says why when no machine is left", () => {
    const pick = pickMachine([
      machine("devbox", { wait: { detail: "devbox is offline" } }),
      machine("laptop", { freeSlots: 0 }),
    ]);
    expect(pick).toEqual({
      machineId: null,
      reason: "devbox is offline; laptop has no free slot",
      skipped: [
        { id: "id-devbox", name: "devbox", skip: "wait", detail: "devbox is offline" },
        { id: "id-laptop", name: "laptop", skip: "full", detail: "laptop has no free slot" },
      ],
    });
  });

  it("says a reason the machines share once, naming them where it doesn't", () => {
    const none = { detail: "No provider is switched on in Settings → Providers" };
    const pick = pickMachine([machine("engine", { wait: none }), machine("devbox", { wait: none })]);
    expect(pick.reason).toBe("No provider is switched on in Settings → Providers (engine, devbox)");
  });

  it("gives the one reason when there is one machine, and says so when there are none", () => {
    expect(pickMachine([machine("devbox", { freeSlots: 0 })]).reason).toBe("devbox has no free slot");
    expect(pickMachine([]).reason).toBe("no machine works for this board yet");
  });
});

describe("pickMachine: the order", () => {
  it("prefers always on to often offline, before free slots", () => {
    const pick = pickMachine([
      machine("laptop", { alwaysOn: false, freeSlots: 9 }),
      machine("server", { alwaysOn: true, freeSlots: 1 }),
    ]);
    expect(pick).toMatchObject({ name: "server", reason: "always on, unlike laptop (1 free slot)" });
  });

  it("then the most free slots", () => {
    const pick = pickMachine([machine("a", { freeSlots: 1 }), machine("b", { freeSlots: 3 })]);
    expect(pick).toMatchObject({ name: "b", reason: "the most free slots (3 free slots)", runnersUp: ["id-a"] });
  });

  it("then a fresh reading before a stale or missing one", () => {
    const stale = { reading: reading(0, 1), ageMs: READING_STALE_AFTER_MS + 1 };
    expect(
      picked([machine("a", { load: stale }), machine("b", { load: { reading: reading(0.9, 0.1), ageMs: 0 } })]),
    ).toBe("b");
    const pick = pickMachine([machine("a", { load: null }), machine("b")]);
    expect(pick).toMatchObject({ name: "b", reason: "the same free slots as a, whose last reading is missing" });
  });

  it("then the most spare processor and memory", () => {
    const pick = pickMachine([
      machine("a", { load: { reading: reading(0.7, 0.3), ageMs: 0 } }),
      machine("b", { load: { reading: reading(0.2, 0.6), ageMs: 0 } }),
    ]);
    expect(pick).toMatchObject({ name: "b" });
    expect(pick.reason).toBe("the same free slots as a, and less loaded (processor 20% busy, 60% of memory free)");
  });

  it("then the name, also when readings differ by a hair", () => {
    const pick = pickMachine([
      machine("b", { load: { reading: reading(0.2, 0.5), ageMs: 0 } }),
      machine("a", { load: { reading: reading(0.205, 0.5), ageMs: 0 } }),
    ]);
    expect(pick).toMatchObject({ name: "a", reason: "as free as b, and first by name" });
  });

  it("names the only one that can take it", () => {
    expect(pickMachine([machine("solo", { freeSlots: 1 })]).reason).toBe(
      "the only machine that can take it now (1 free slot)",
    );
  });
});

describe("the load in a heartbeat", () => {
  it("is read when it can be, and dropped, never the frame, when it can't", () => {
    const load = { cpuBusy: 0.5, cpus: 8, memoryFree: 1, memoryTotal: 2 };
    expect(MachineFrame.parse({ type: "heartbeat", status: "ready", load })).toEqual({
      type: "heartbeat",
      status: "ready",
      load,
    });
    expect(MachineFrame.parse({ type: "heartbeat", status: "ready", load: { cpuBusy: 3 } })).toEqual({
      type: "heartbeat",
      status: "ready",
    });
    // A machine from before readings.
    expect(MachineFrame.parse({ type: "heartbeat", status: "ready" })).toEqual({ type: "heartbeat", status: "ready" });
  });
});

describe("whether a machine is always on", () => {
  const H = 3_600_000;
  const day = (d: string, onlineH: number, watchedH = 24) => ({
    day: d,
    onlineMs: onlineH * H,
    watchedMs: watchedH * H,
  });

  it("is, until two of its last three days show it off", () => {
    expect(alwaysOnFrom([], "2026-01-05")).toBe(true);
    expect(alwaysOnFrom([day("2026-01-04", 8), day("2026-01-03", 24), day("2026-01-02", 24)], "2026-01-05")).toBe(true);
    expect(alwaysOnFrom([day("2026-01-04", 8), day("2026-01-03", 21.9), day("2026-01-02", 24)], "2026-01-05")).toBe(
      false,
    );
    // 22 of 24 hours is on.
    expect(alwaysOnFrom([day("2026-01-04", 22), day("2026-01-03", 22)], "2026-01-05")).toBe(true);
  });

  it("leaves out today, older days, and days the board watched for under half of", () => {
    expect(alwaysOnFrom([day("2026-01-05", 0), day("2026-01-04", 0)], "2026-01-05")).toBe(true);
    expect(alwaysOnFrom([day("2026-01-01", 0), day("2025-12-31", 0)], "2026-01-05")).toBe(true);
    expect(alwaysOnFrom([day("2026-01-04", 0, 11), day("2026-01-03", 0, 11)], "2026-01-05")).toBe(true);
    expect(alwaysOnFrom([day("2026-01-04", 0, 12), day("2026-01-03", 0, 12)], "2026-01-05")).toBe(false);
  });
});

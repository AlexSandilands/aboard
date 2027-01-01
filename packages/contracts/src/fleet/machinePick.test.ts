import { describe, expect, it } from "vitest";
import { pickMachine, type MachineLoad, type PickCandidate } from "./machinePick.ts";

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

describe("pickMachine: who can't be picked", () => {
  it("skips a machine that can't take a task now, with its reason", () => {
    const pick = pickMachine([machine("devbox", { wait: { detail: "devbox is offline" } }), machine("laptop")]);
    expect(pick.machineId).toBe("id-laptop");
  });
});

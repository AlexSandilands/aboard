import { describe, expect, it } from "vitest";
import { createLoadMeter, type LoadSources } from "./load.ts";

const core = (busy: number, idle: number) => ({ times: { user: busy, nice: 0, sys: 0, idle, irq: 0 } });

function sources(samples: Array<Array<ReturnType<typeof core>>>, free = 4e9, total = 16e9): LoadSources {
  let i = 0;
  return {
    cpus: () => samples[Math.min(i++, samples.length - 1)]!,
    freeMemory: () => free,
    totalMemory: () => total,
  };
}

describe("a machine's load", () => {
  it("is the processor's share busy since the last reading, over every core, with its memory", () => {
    const read = createLoadMeter(
      () => ({ freeSlots: 2, byBoard: { "": 2 } }),
      sources([
        [core(100, 900), core(100, 900)],
        // 300 of 400 spent busy on the two cores since.
        [core(250, 950), core(250, 950)],
        // Idle since.
        [core(250, 1950), core(250, 1950)],
      ]),
    );
    expect(read()).toEqual({
      cpuBusy: 0.75,
      cpus: 2,
      memoryFree: 4e9,
      memoryTotal: 16e9,
      freeSlots: 2,
      byBoard: { "": 2 },
    });
    expect(read()).toMatchObject({ cpuBusy: 0 });
  });

  it("leaves out the free slots a machine can't count, and never fails a heartbeat", () => {
    const quiet = createLoadMeter(() => null, sources([[core(0, 100)], [core(0, 100)]]));
    expect(quiet()).toEqual({ cpuBusy: 0, cpus: 1, memoryFree: 4e9, memoryTotal: 16e9 });
    const broken = createLoadMeter(() => ({ freeSlots: 1 }), {
      ...sources([[core(0, 100)]]),
      freeMemory: () => {
        throw new Error("no /proc");
      },
    });
    expect(broken()).toBeNull();
  });

  it("reads this computer", () => {
    const load = createLoadMeter()();
    expect(load).toMatchObject({ cpus: expect.any(Number), memoryTotal: expect.any(Number) });
    expect(load!.cpuBusy).toBeGreaterThanOrEqual(0);
    expect(load!.cpuBusy).toBeLessThanOrEqual(1);
  });
});

import { cpus as osCpus, freemem, totalmem, type CpuInfo } from "node:os";
import type { MachineLoad } from "@repo/contracts";

// How busy this machine is, sent with each heartbeat for the board's pick on Any machine (ADR 0039). The processor is
// measured from what each core spent since the last reading, which works the same on Linux, macOS and Windows; the load
// average would not (Windows has none). Memory is what the system says is free for programs.

export interface LoadSources {
  cpus: () => Pick<CpuInfo, "times">[];
  freeMemory: () => number;
  totalMemory: () => number;
}

const SYSTEM: LoadSources = { cpus: osCpus, freeMemory: freemem, totalMemory: totalmem };

interface Times {
  busy: number;
  total: number;
}

function timesOf(cpus: readonly Pick<CpuInfo, "times">[]): Times {
  let busy = 0;
  let total = 0;
  for (const { times } of cpus) {
    const all = times.user + times.nice + times.sys + times.idle + times.irq;
    busy += all - times.idle;
    total += all;
  }
  return { busy, total };
}

/**
 * Reads the machine's load: the processor's share busy since the previous reading (since the meter was made, for the
 * first), and its memory. `freeSlots` adds the tasks it can start now, across its boards, when it can say.
 */
export function createLoadMeter(
  freeSlots: () => number | null = () => null,
  sources: LoadSources = SYSTEM,
): () => MachineLoad | null {
  let last = timesOf(sources.cpus());
  return () => {
    try {
      const cpus = sources.cpus();
      const now = timesOf(cpus);
      const spent = now.total - last.total;
      const cpuBusy = spent > 0 ? Math.min(1, Math.max(0, (now.busy - last.busy) / spent)) : 0;
      last = now;
      const slots = freeSlots();
      return {
        cpuBusy: Math.round(cpuBusy * 1000) / 1000,
        cpus: Math.max(1, cpus.length),
        memoryFree: sources.freeMemory(),
        memoryTotal: sources.totalMemory(),
        ...(slots === null ? {} : { freeSlots: Math.max(0, Math.floor(slots)) }),
      };
    } catch {
      // A reading is a help to the pick, never a reason for the heartbeat to fail.
      return null;
    }
  };
}

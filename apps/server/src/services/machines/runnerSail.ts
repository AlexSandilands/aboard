import { MachineSailConfig, type MachineSailAck } from "@repo/contracts";
import { SAIL_ENGINE_KEY, SAIL_MACHINE_TOTALS_KEY, SAIL_PAUSED_KEY } from "../sailKeys.ts";
import { GATED_STATE } from "../../db/repos/index.ts";
import type { Core } from "../core.ts";

// A runner's side of Sail on the machine (docs/features/fleet.md#sail-on-the-machine): Cortex decides every run and
// sends it here as a job (ADR 0044), so the runner runs no engine of its own. What it keeps of the board's Sail is what
// holds the runs it is sent: this machine's limits, Pause Sail and the approval gate.

/** Where the config last sent is kept, in `runner_state`. */
const STATE_KEY = "sail";

export interface RunnerSailService {
  /** Takes the board's limits, Pause Sail and approval gate as this runner's own. Answers with the revision taken. */
  apply(config: MachineSailConfig): MachineSailAck;
  /** The revision last taken; null when the board never sent one. */
  revision(): string | null;
}

export function createRunnerSailService(core: Core): RunnerSailService {
  const { repos } = core;

  const stored = (): MachineSailConfig | null => {
    const raw = repos.workingCopies.state(STATE_KEY);
    if (!raw) return null;
    try {
      return MachineSailConfig.parse(JSON.parse(raw));
    } catch {
      return null;
    }
  };

  return {
    apply(config) {
      core.write((fx) => {
        repos.settings.set(SAIL_ENGINE_KEY, config.engine);
        if (config.machineTotals) repos.settings.set(SAIL_MACHINE_TOTALS_KEY, config.machineTotals);
        else repos.settings.delete(SAIL_MACHINE_TOTALS_KEY);
        repos.settings.set(SAIL_PAUSED_KEY, config.paused);
        repos.workingCopies.setState(STATE_KEY, JSON.stringify(config));
        repos.workingCopies.setState(GATED_STATE, config.approvals ? "1" : "0");
        fx.sail();
      });
      return { revision: config.revision };
    },
    revision: () => stored()?.revision ?? null,
  };
}

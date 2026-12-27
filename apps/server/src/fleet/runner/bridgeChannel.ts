import type { BridgeRequestMethod } from "@repo/contracts";
import { untilShared } from "../../integrations/sharing.ts";
import { ASK_WITHIN_MS, CortexUnreachableError, type CortexLink } from "./cortexLink.ts";

// A runner's way to ask its Cortex something: over the connection the runner opened (ADR 0042), at once. And how
// Cortex's read of this runner's change log, held open while there is nothing new, learns that there is.

export interface BridgeChannel {
  /**
   * Asks Cortex. Rejects with Cortex's refusal, or with `CortexUnreachableError` while this runner isn't connected to
   * one or it doesn't answer in time.
   */
  request(method: BridgeRequestMethod, params: unknown, timeoutMs?: number): Promise<unknown>;
  /**
   * Resolves when the change log grew (`wake`), or after about `ms`: when the waits of the machine's other boards end, so
   * that what each board asks next comes together and is read once (docs/features/fleet.md#one-machine-many-boards).
   */
  wait(ms: number): Promise<void>;
  /** Ends every `wait`. */
  wake(): void;
}

export function createBridgeChannel(deps: {
  /** The Cortex this runner's store works for; null while it has none. */
  cortex: () => CortexLink | null;
}): BridgeChannel {
  const sleepers = new Set<() => void>();
  return {
    request(method, params, timeoutMs) {
      const cortex = deps.cortex();
      if (!cortex) return Promise.reject(new CortexUnreachableError("This machine isn't connected to Cortex"));
      return cortex.ask(method, params, timeoutMs ?? ASK_WITHIN_MS);
    },

    wait(ms) {
      return new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer);
          sleepers.delete(done);
          resolve();
        };
        const timer = setTimeout(done, untilShared(ms));
        timer.unref();
        sleepers.add(done);
      });
    },

    wake() {
      for (const done of sleepers) done();
    },
  };
}

import { Worker } from "node:worker_threads";
import type { Answers } from "./answer.ts";

// The host's health check while an update is under way (ADR 0060): a host that gets no answer ends the container, and each
// such stop takes one of the new version's tries. The entry point answers until the new version wants the port.

export interface Answering {
  /** Answers on the server's port, if it doesn't already. Resolves once it does or can't yet, which is logged and stops nothing. */
  start(): Promise<void>;
  /** Lets go of the port. */
  stop(): Promise<void>;
}

/** `file`: answer.ts, or its bundle. A thread of its own, as the entry point's is busy for as long as it copies the data. */
export function createAnswering(file: URL, answers: Answers, warn: (why: string) => void): Answering {
  let running: { thread: Worker; settled: Promise<void> } | null = null;
  return {
    start() {
      if (running) return running.settled;
      const thread = new Worker(file, { workerData: answers });
      const settled = new Promise<void>((resolve) => {
        thread.once("message", (why: string | null) => {
          if (why !== null) warn(why);
          resolve();
        });
        thread.once("error", (error) => {
          warn(messageOf(error));
          resolve();
        });
        thread.once("exit", () => resolve());
      });
      running = { thread, settled };
      return settled;
    },
    async stop() {
      const thread = running?.thread;
      running = null;
      await thread?.terminate();
    },
  };
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

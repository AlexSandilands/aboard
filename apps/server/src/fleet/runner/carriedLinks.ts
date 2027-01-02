import { CallToolReply, type AgentSessionRef, type T3ThreadRef } from "@repo/contracts";
import { logInfo, messageOf, type Logger } from "../../integrations/util.ts";
import type { BridgeChannel } from "./bridgeChannel.ts";
import { CortexUnreachableError } from "./cortexLink.ts";

// A session or T3 Code thread a machine started for a task it was carried (ADR 0042) goes back to Cortex in the job's
// updates or the call's answer, and Cortex links it. If that answer is lost, nothing links it: so the machine also sends
// the link itself, as a passed-on `link` call, until Cortex takes it. `link` is idempotent, so one that arrived both
// ways is linked once.

/** Waits between tries while Cortex can't be reached: soon at first, then every half hour, for about a day. */
export const RELINK_DELAYS_MS: readonly number[] = [
  5_000,
  30_000,
  2 * 60_000,
  10 * 60_000,
  ...Array<number>(48).fill(30 * 60_000),
];

/** What a machine started for a carried task, to link on it. */
export type CarriedLinkInput =
  | { agentSession: AgentSessionRef; label?: string | undefined }
  /** `planning`: a thread that plans several tasks (TaskLink's own). */
  | { t3Thread: T3ThreadRef; label?: string | undefined; planning?: true };

export interface CarriedLinker {
  /** Sends the link to Cortex, now and again until it answers. Never throws. Resolves once it is linked or given up. */
  link(taskId: string, input: CarriedLinkInput, actor: string): Promise<void>;
}

export function createCarriedLinker(deps: {
  bridge: Pick<BridgeChannel, "request">;
  /** Whether this machine works for a Cortex at all; with none, there is nothing to link on. */
  connected: () => boolean;
  delaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
  log?: Logger;
}): CarriedLinker {
  const log = deps.log ?? console;
  const delays = deps.delaysMs ?? RELINK_DELAYS_MS;
  const sleep =
    deps.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms).unref();
      }));

  /** The call as the `link` tool takes it from a machine: Cortex adds which machine, from the connection. */
  const callOf = (taskId: string, input: CarriedLinkInput, actor: string) => {
    const label = input.label ? { label: input.label } : {};
    if ("t3Thread" in input) {
      const { environmentId, threadId } = input.t3Thread;
      return {
        name: "link",
        arguments: { task: taskId, t3Thread: { environmentId, threadId }, ...label },
        actor,
        ...(input.planning ? { planning: true } : {}),
      };
    }
    const { harness, sessionId, cwd, tmux } = input.agentSession;
    return {
      name: "link",
      arguments: { task: taskId, agentSession: { harness, sessionId, cwd }, ...label },
      actor,
      // Beside the arguments, as only the machine says which terminal.
      ...(tmux ? { tmux } : {}),
    };
  };

  return {
    async link(taskId, input, actor) {
      if (!deps.connected()) return;
      const call = callOf(taskId, input, actor);
      const what =
        "t3Thread" in input ? `thread ${input.t3Thread.threadId}` : `session ${input.agentSession.sessionId}`;
      for (let attempt = 0; ; attempt++) {
        try {
          const reply = CallToolReply.parse(await deps.bridge.request("callTool", call));
          // Cortex's refusal (the task is gone, say) is its answer: asking again gets the same one.
          if (reply.isError) logInfo(log, "fleet", `Cortex didn't link ${what}: ${reply.text.slice(0, 200)}`);
          return;
        } catch (error) {
          if (!(error instanceof CortexUnreachableError)) {
            logInfo(log, "fleet", `Cortex refused to link ${what}: ${messageOf(error)}`);
            return;
          }
          const wait = delays[attempt];
          if (wait === undefined) {
            logInfo(log, "fleet", `gave up linking ${what} on Cortex: ${messageOf(error)}`);
            return;
          }
          await sleep(wait);
        }
      }
    },
  };
}

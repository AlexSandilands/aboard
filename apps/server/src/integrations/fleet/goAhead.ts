import { GoAheadReply } from "@repo/contracts";
import { MachineWaitError, RunAbandonedError, type Runner } from "../../sail/types.ts";
import type { Services } from "../../services/types.ts";
import { messageOf } from "../util.ts";

/**
 * A machine the board picked for a task on Any machine asks the board before it first starts anything on it
 * (fleet.md#any-machine, ADR 0039). The board says yes only while this machine still holds the task, so a machine that
 * dropped out and was replaced never runs the task beside the one picked after it. Once given, the task starts here
 * without asking again. A board that can't be reached leaves the task waiting, the attempt not spent; a refusal stops the
 * run, and the board's release of the task follows.
 */
export function askGoAheadFirst(
  deps: { services: () => Services; ask: (taskId: string) => Promise<unknown> },
  next: Runner,
): Runner {
  return {
    async start(request, update) {
      const { taskId } = request.run;
      if (taskId && deps.services().workingCopies.asksGoAhead(taskId)) {
        let answer: GoAheadReply;
        try {
          answer = GoAheadReply.parse(await deps.ask(taskId));
        } catch (error) {
          throw new MachineWaitError(`the board didn't say it may start here yet (${messageOf(error)})`);
        }
        if (!answer.given) throw new RunAbandonedError(answer.why ?? "the board took the task back");
        deps.services().workingCopies.goAheadGiven(taskId);
      }
      return next.start(request, update);
    },
  };
}

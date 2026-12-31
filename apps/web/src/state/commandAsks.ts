import { commandAnswerPath, type CommandRun } from "@repo/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { AnswerOutcome } from "~/components/commands/commandAsks.logic";
import { toastManager } from "~/components/ui/toast";
import { ApiError, api } from "~/lib/api";
import { queryKeys } from "./queries";

/** Sends the owner's yes or no to a command that waits for one. */
export async function answerCommand(id: string, yes: boolean): Promise<AnswerOutcome> {
  try {
    await api<CommandRun>(commandAnswerPath(id), { method: "POST", body: { yes } });
    return "answered";
  } catch (error) {
    // Answered on another device, taken back by who asked, or run out, while it was on screen.
    if (error instanceof ApiError && (error.code === "CONFLICT" || error.code === "NOT_FOUND")) return "late";
    throw error;
  }
}

/** The answer to a command that waits (ADR 0061). Its yes starts it: how it ends is told to whoever asked. */
export function useAnswerCommand() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ ask, yes }: { ask: Pick<CommandRun, "id" | "by">; yes: boolean }) => answerCommand(ask.id, yes),
    onSuccess: (outcome, { ask, yes }) => {
      if (outcome === "late") {
        toastManager.add({ type: "info", title: "That request was already answered, taken back or ran out" });
      } else if (yes) {
        toastManager.add({ type: "success", title: "Started", description: `${ask.by.name} is told how it ends.` });
      }
    },
    onError: (error) => toastManager.add({ type: "error", title: "Couldn't answer it", description: error.message }),
    onSettled: () => client.invalidateQueries({ queryKey: queryKeys.session }),
  });
}

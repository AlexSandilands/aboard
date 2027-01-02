import type { AgentHarness, StartSessionResult } from "@repo/contracts";
import { copyToClipboard } from "~/components/task/InlineInput";
import { toastManager } from "~/components/ui/toast";
import { harnessLabel, startedDescription } from "./sessionLaunch.logic";

/**
 * Toasts what starting a session did: the machine it runs on, what it is linked to, and a button that copies the
 * command to attach to its tmux session there.
 */
export function announceSession(
  result: StartSessionResult,
  {
    harness,
    taskNumbers,
    existingWorktree = false,
    title,
    notes = [],
  }: {
    harness: AgentHarness;
    taskNumbers: readonly number[];
    /** The session runs in a task's existing worktree rather than a new one. */
    existingWorktree?: boolean;
    /** Instead of "Started <CLI> on <machine>": a custom hand-off's own title. */
    title?: string;
    /** Said after the description: what didn't go as a custom hand-off asked. */
    notes?: readonly string[];
  },
) {
  announceStarted(result.command, {
    title: title ?? `Started ${harnessLabel(harness)} on ${result.detached.machine}`,
    description: [startedDescription(result, harness, taskNumbers, existingWorktree), ...notes].join(" "),
  });
}

/** The toast of a session that runs in tmux on a machine, with a button that copies the command to attach to it. */
export function announceStarted(
  command: string,
  { type = "success", title, description }: { type?: "success" | "warning"; title: string; description: string },
) {
  const toastId = toastManager.add({
    type,
    title,
    description,
    // The clipboard can refuse a write that comes after the request; a click is a fresh gesture.
    actionProps: {
      children: "Copy command",
      onClick: () => {
        toastManager.close(toastId);
        copyToClipboard(command, "command");
      },
    },
  });
}

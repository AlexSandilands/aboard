import type { AgentSessionSnapshot, ResumeCommand, ResumeMode } from "@repo/contracts";
import { useCallback } from "react";
import { copyToClipboard } from "~/components/task/InlineInput";
import { toastManager } from "~/components/ui/toast";
import { api, ApiError } from "~/lib/api";
import { useResumeSession, withLoadingToast } from "~/state/mutations";
import { useDialogs } from "~/state/ui";
import { detachedLine } from "~/components/handoff/sessionLaunch.logic";
import type { SessionLink } from "./sessions.logic";
import { useT3OfferToast } from "./useT3OfferToast";

/** Copies the command that resumes a session by hand, as the server builds it for this machine's shell. */
export async function copyResumeCommand(linkId: string, mode: ResumeMode = "resume"): Promise<void> {
  try {
    const { command } = await withLoadingToast("Building the resume command…", () =>
      api<ResumeCommand>(`/api/links/${encodeURIComponent(linkId)}/resume-command?mode=${mode}`),
    );
    copyToClipboard(command, "resume command");
  } catch (error) {
    toastManager.add({
      type: "error",
      title: "Couldn't build the resume command",
      description: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * "Open in terminal" for an agent session: a running session opens the warning dialog instead, and a terminal that
 * won't start leaves a toast with the command to copy. `fromMenu` is for a caller with nothing on screen to show
 * `opening` on.
 */
export function useSessionActions(taskId: string, { fromMenu = false } = {}) {
  const resume = useResumeSession({ silent: true, ...(fromMenu ? { doing: "Opening the session…" } : {}) });
  const openWarning = useDialogs((s) => s.openSessionWarning);
  const offerToast = useT3OfferToast();
  const { mutate } = resume;

  const open = useCallback(
    (link: SessionLink, mode: ResumeMode = "resume", force = false, onDone?: () => void) => {
      mutate(
        { linkId: link.id, mode, force },
        {
          onSuccess: (result) => {
            onDone?.();
            if (result.detached) {
              // Nothing opens here: the session runs in tmux on its machine, where the user attaches to it.
              const { machine, state } = result.detached;
              const toastId = toastManager.add({
                type: "success",
                title: state === "running" ? `Still running on ${machine}` : `Resumed on ${machine}`,
                description: detachedLine(machine, result.command),
                actionProps: {
                  children: "Copy command",
                  onClick: () => {
                    toastManager.close(toastId);
                    copyToClipboard(result.command, "command");
                  },
                },
              });
              return;
            }
            if (result.launched) return;
            const toastId = toastManager.add({
              type: "error",
              title: "Couldn't open a terminal",
              description: `${result.error ?? "The terminal didn't start."} Run the command yourself instead.`,
              actionProps: {
                children: "Copy command",
                onClick: () => {
                  toastManager.close(toastId);
                  copyToClipboard(result.command, "resume command");
                },
              },
            });
          },
          onError: (error) => {
            onDone?.();
            if (error instanceof ApiError && error.code === "CONFLICT") {
              openWarning({
                taskId,
                linkId: link.id,
                snapshot: (error.details as AgentSessionSnapshot | null) ?? null,
              });
              return;
            }
            void offerToast("Couldn't open the session", error, taskId);
          },
        },
      );
    },
    [mutate, openWarning, offerToast, taskId],
  );

  /** What is being opened, until it is known whether it did. */
  const opening = resume.isPending ? resume.variables.mode : null;
  return { open, opening };
}

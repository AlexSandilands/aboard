import {
  SAIL_FIX_PRS,
  prProblems,
  prRowSlot,
  type PrFixInfo,
  type PrRowSlot,
  type TaskLink,
  type TaskSummary,
} from "@repo/contracts";
import { ClipboardCopyIcon } from "lucide-react";
import { canFixPr } from "~/components/board/cardLinks.logic";
import { T3Icon } from "~/components/sessions/SessionParts";
import { copyPrompt } from "~/components/task/InlineInput";
import { MenuItem } from "~/components/ui/menu";
import { toastManager } from "~/components/ui/toast";
import { api } from "~/lib/api";
import {
  useBoardProject,
  useSailEpicScope,
  useSailRuns,
  useSailScope,
  useSettings,
  useT3Status,
} from "~/state/queries";
import { withLoadingToast } from "~/state/mutations";
import { useDialogs } from "~/state/ui";
import { canStartT3Thread } from "./handoff.logic";
import { prSailState } from "./fixPr.logic";
import { t3InMenus } from "./machineT3.logic";
import { useHeldT3Entry } from "./useHeldT3Entry";
import { PrefetchT3LaunchOptions } from "./LaunchPrefetch";

type PrLink = Extract<TaskLink, { kind: "pr" }>;
type SlotTask = Pick<
  TaskSummary,
  "id" | "kind" | "status" | "archivedAt" | "projectId" | "parent" | "attention" | "links" | "hold"
>;

/**
 * The one action slot of a PR link's row, on the panel and on the card (`prRowSlot`): Merge, Fix in →, or what Sail's
 * Fix PRs is doing. Sail's scopes are only read while the PR has something to fix.
 */
export function usePrSlot(task: SlotTask, link: PrLink): PrRowSlot {
  const canFix = canFixPr(task, link);
  const needsFix = canFix && task.status !== "done" && prProblems(link.snapshot).length > 0;
  const project = useSailScope(task.projectId, needsFix);
  const epic = useSailEpicScope(task.projectId, task.parent?.id ?? "", needsFix && !!task.parent);
  const entry = (epic.data ?? project.data)?.find((e) => e.automation === SAIL_FIX_PRS);
  const fixOn = needsFix && (entry?.enabled ?? false);
  // Fix PRs' runs say whether it is at work on this PR; only read while it is on and the PR has a problem.
  const runs = useSailRuns(fixOn ? { taskId: task.id } : null).data;
  const sail = fixOn
    ? prSailState({
        fixOn,
        runs,
        task,
        linkId: link.id,
        attention: task.attention,
        prNumber: link.ref?.number,
      })
    : null;
  return prRowSlot({ taskStatus: task.status, snapshot: link.snapshot, canFix, sail });
}

/**
 * Whether "Fix in →" can start a T3 Code thread. No CLI session: the board has no terminal to open one in, and no T3
 * Code but that of the machine holding the task.
 */
function useFixInT3(task: Pick<TaskSummary, "status" | "archivedAt" | "projectId" | "hold">): boolean {
  const t3 = useT3Status();
  const settings = useSettings().data;
  const onMachine = useHeldT3Entry({
    hold: t3InMenus(settings) ? task.hold : null,
    projectId: task.projectId,
  });
  const project = useBoardProject(task.projectId);
  return !!onMachine?.enabled || (!!t3 && canStartT3Thread(task, project, t3, settings));
}

/** Copies Fix PRs' prompt for the PR's problems now, for a session the board can't start. */
export async function copyFixPrompt(linkId: string) {
  try {
    const fix = await withLoadingToast("Building the fix prompt…", () =>
      api<PrFixInfo>(`/api/links/${encodeURIComponent(linkId)}/fix`),
    );
    copyPrompt(fix.prompt, "fix prompt");
  } catch (error) {
    toastManager.add({
      type: "error",
      title: "Couldn't build the fix prompt",
      description: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * What "Fix in →" offers: a T3 Code thread (its launch dialog, pre-filled with Fix PRs' prompt and working on the PR's
 * own branch), or the prompt to paste into any other agent.
 */
export function FixInMenuItems({ task, link }: { task: SlotTask; link: PrLink }) {
  const t3 = useFixInT3(task);
  return (
    <>
      {t3 ? <PrefetchT3LaunchOptions taskId={task.id} /> : null}
      {t3 ? (
        <MenuItem onClick={() => useDialogs.getState().openT3Launch(task.id, link.id)}>
          <T3Icon />
          T3 Code thread…
        </MenuItem>
      ) : null}
      <MenuItem onClick={() => void copyFixPrompt(link.id)}>
        <ClipboardCopyIcon />
        Copy fix prompt
      </MenuItem>
    </>
  );
}

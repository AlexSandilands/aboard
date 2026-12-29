import {
  CHECK_CHOICES,
  checkFlags,
  needsApproval,
  type CloseTaskInput,
  type TaskStatus,
  type TaskSummary,
} from "@repo/contracts";

import type { PickResolution } from "~/components/task/CloseTaskDialog";
import { copyToClipboard } from "~/components/task/InlineInput";
import { toastManager } from "~/components/ui/toast";
import { moveUpdate, sailUpdate } from "~/components/task/automation.logic";
import { useEditLabels, useMoveTask, useResolveTask, useUpdateTask } from "~/state/mutations";
import { useBoardPick } from "~/state/ui";
import { bulkMove, bulkSummary, referenceList, type BulkCheck, type BulkMove } from "./bulkMenu.logic";

/** Runs `fn` on every task at once and counts how many the server took. */
async function runAll<T>(tasks: readonly T[], fn: (task: T) => Promise<unknown>) {
  const results = await Promise.allSettled(tasks.map(fn));
  const failed = results.filter((r) => r.status === "rejected").length;
  const refused = tasks.filter((_, i) => results[i]?.status === "rejected");
  return { ok: results.length - failed, failed, refused };
}

function toast(title: string, counts: { ok: number; skipped?: number; unapproved?: number; failed?: number }) {
  const problem = (counts.failed ?? 0) > 0 || (counts.unapproved ?? 0) > 0 || counts.ok === 0;
  toastManager.add({ type: problem ? "warning" : "success", title });
  return counts;
}

/**
 * The card menu's bulk actions. Each runs the existing mutation once per task (so the optimistic move and its rollback
 * still work) and shows one summary toast instead of one per task: the mutations are silent, failures are counted.
 */
export function useBulkActions() {
  const { mutateAsync: moveTask } = useMoveTask({ silent: true });
  const { mutateAsync: updateTask } = useUpdateTask({ silent: true });
  const { mutateAsync: editLabels } = useEditLabels({ silent: true });
  const { mutateAsync: resolveTask } = useResolveTask({ silent: true });

  const move = async (tasks: readonly TaskSummary[], status: TaskStatus, label: string) => {
    const plan: BulkMove = bulkMove(tasks, status);
    // The plan gate is checked up front; a PLAN_REQUIRED the server still answers with (a plan deleted meanwhile) counts
    // with the rest as failed; the summary toast is the only one.
    const { ok, failed } = await runAll(plan.move, (t) => moveTask({ id: t.id, ...moveUpdate(t, status) }));
    const counts = { ok, skipped: plan.refused.length, failed };
    toast(
      bulkSummary((n) => `Moved ${n} to ${label}`, counts, "no plan"),
      counts,
    );
  };

  const setPriority = async (tasks: readonly TaskSummary[], on: boolean) => {
    const { ok, failed } = await runAll(tasks, (t) => updateTask({ id: t.id, priority: on }));
    toast(
      bulkSummary((n) => (on ? `Marked ${n} as priority` : `Removed priority from ${n}`), { ok, failed }),
      { ok, failed },
    );
  };

  // Off clears Sail to Default, which behaves the same and keeps the panel reading "Default".
  const setSail = async (tasks: readonly TaskSummary[], on: boolean) => {
    let unapproved = 0;
    const { ok, failed } = await runAll(tasks, async (t) => {
      const reply = await updateTask({ id: t.id, ...sailUpdate(t, on) });
      // On is a yes to the version the card had: one that changed just before keeps the flag and still waits.
      if (on && needsApproval(reply)) unapproved += 1;
    });
    const counts = { ok, unapproved, failed };
    toast(
      bulkSummary((n) => `Turned Sail ${on ? "on" : "off"} for ${n}`, counts),
      counts,
    );
  };

  const setCheck = async ({ choice, change, refused, why }: BulkCheck) => {
    const { ok, failed } = await runAll(change, (t) => updateTask({ id: t.id, ...checkFlags(choice) }));
    const counts = { ok, skipped: refused.length, failed };
    toast(
      bulkSummary((n) => `Set ${n} to check with you: ${CHECK_CHOICES[choice].label}`, counts, why),
      counts,
    );
  };

  // Off is an explicit false: clearing to Default would leave auto-review on while the board's setting is on.
  const setAutoReview = async (tasks: readonly TaskSummary[], on: boolean) => {
    const { ok, failed } = await runAll(tasks, (t) => updateTask({ id: t.id, autoReview: on }));
    toast(
      bulkSummary((n) => `Turned auto-review ${on ? "on" : "off"} for ${n}`, { ok, failed }),
      { ok, failed },
    );
  };

  const archive = async (tasks: readonly TaskSummary[], archived: boolean) => {
    // They leave the pick as they leave the view, at once, so what is picked while this runs is a pick of its own. The
    // ones the server refused come back to both, to try again.
    const before = useBoardPick.getState();
    const taken = tasks.map((t) => t.id);
    before.setPicked(taken, false);
    const { ok, failed, refused } = await runAll(tasks, (t) => updateTask({ id: t.id, archived }));
    if (failed > 0) before.returnPicked({ before, taken, refused: refused.map((t) => t.id) });
    toast(
      bulkSummary((n) => `${archived ? "Archived" : "Unarchived"} ${n}`, { ok, failed }),
      { ok, failed },
    );
  };

  const setLabel = async (tasks: readonly TaskSummary[], label: string, mode: "add" | "remove") => {
    const { ok, failed } = await runAll(tasks, (t) =>
      editLabels({ id: t.id, ...(mode === "add" ? { add: label } : { remove: label }) }),
    );
    toast(
      bulkSummary((n) => (mode === "add" ? `Added “${label}” to ${n}` : `Removed “${label}” from ${n}`), {
        ok,
        failed,
      }),
      {
        ok,
        failed,
      },
    );
  };

  const closeAll = async (tasks: readonly { id: string }[], input: CloseTaskInput) => {
    const { ok, failed } = await runAll(tasks, (t) => resolveTask({ id: t.id, ...input }));
    toast(
      bulkSummary((n) => `Closed ${n}`, { ok, failed }),
      { ok, failed },
    );
    return failed === 0;
  };
  const wontDo = (tasks: readonly TaskSummary[]) => closeAll(tasks, { resolution: "wont_do" });
  /** Done by, or a duplicate of, `byTask`: true when every task was closed. */
  const closeAgainst = (tasks: readonly { id: string }[], resolution: PickResolution, byTask: string) =>
    closeAll(tasks, { resolution, byTask });

  const copyReferences = (tasks: readonly TaskSummary[]) => copyToClipboard(referenceList(tasks), "references");

  return {
    move,
    setPriority,
    setSail,
    setCheck,
    setAutoReview,
    archive,
    setLabel,
    wontDo,
    closeAgainst,
    copyReferences,
  };
}

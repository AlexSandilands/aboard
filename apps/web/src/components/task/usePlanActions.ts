import type { StepPatch, StepStatus } from "@repo/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";

import { api } from "~/lib/api";
import { useAddPhase, useAddSteps, useTaskPartEdit } from "~/state/mutations";
import { queryKeys } from "~/state/queryKeys";
import {
  applyStepOrder,
  patchPhase,
  patchStep,
  placementOf,
  removePhase,
  removeStep,
  type StepOrder,
} from "./plan.logic";

const stepPath = (id: string) => `/api/steps/${encodeURIComponent(id)}`;
const phasePath = (id: string) => `/api/phases/${encodeURIComponent(id)}`;

/**
 * Plan mutations. An edit shows in the task at once, so the timeline and the "you are here" marker move instantly, and
 * goes back if it isn't saved. A new step or phase has no id until the server made it: adding one resolves once
 * the task has it, and its row shows as waiting until then (`useAdding`).
 */
export function usePlanActions(taskId: string) {
  const { mutate: edit } = useTaskPartEdit(taskId);
  const queryClient = useQueryClient();
  const { mutateAsync: addSteps } = useAddSteps({ errorTitle: "Couldn't add the step" });
  const { mutateAsync: addPhase } = useAddPhase({ errorTitle: "Couldn't add the phase" });

  return useMemo(() => {
    const readTask = () => queryClient.invalidateQueries({ queryKey: queryKeys.task(taskId) });
    const editStep = (stepId: string, patch: StepPatch) =>
      edit({
        send: () => api(stepPath(stepId), { method: "PATCH", body: patch }),
        show: (d) => patchStep(d, stepId, patch),
      });
    return {
      /** The task the plan is on, for what is attached to it (pasted images). */
      taskId,
      setStepStatus(stepId: string, status: StepStatus) {
        editStep(stepId, { status });
      },
      renameStep(stepId: string, title: string) {
        editStep(stepId, { title });
      },
      setStepNotes(stepId: string, notes: string | null) {
        editStep(stepId, { notes });
      },
      deleteStep(stepId: string) {
        edit({ send: () => api(stepPath(stepId), { method: "DELETE" }), show: (d) => removeStep(d, stepId) });
      },
      /** Persists a drag: `order` is the full post-drop order, `stepId` the dragged step. */
      moveStep(stepId: string, order: StepOrder) {
        const placement = placementOf(order, stepId);
        if (!placement) return;
        edit({
          send: () => api(`${stepPath(stepId)}/move`, { body: placement }),
          show: (d) => applyStepOrder(d, order),
        });
      },
      async addStep(phaseId: string, title: string) {
        await addSteps({ phaseId, steps: [{ title }] });
        await readTask();
      },
      async addPhase(title: string) {
        await addPhase({ taskId, title });
        await readTask();
      },
      renamePhase(phaseId: string, title: string) {
        edit({
          send: () => api(phasePath(phaseId), { method: "PATCH", body: { title } }),
          show: (d) => patchPhase(d, phaseId, { title }),
        });
      },
      deletePhase(phaseId: string) {
        edit({ send: () => api(phasePath(phaseId), { method: "DELETE" }), show: (d) => removePhase(d, phaseId) });
      },
    };
  }, [taskId, queryClient, edit, addSteps, addPhase]);
}

export type PlanActions = ReturnType<typeof usePlanActions>;

import type { StepPatch, StepStatus } from "@repo/contracts";
import { useMemo } from "react";

import { api } from "~/lib/api";
import { useAddPhase, useAddSteps, useTaskPartEdit } from "~/state/mutations";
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
 * goes back if it isn't saved. A new step or phase has no id until the server made it, so it shows then.
 */
export function usePlanActions(taskId: string) {
  const { mutate: edit } = useTaskPartEdit(taskId);
  const { mutate: mutateAddSteps } = useAddSteps();
  const { mutate: mutateAddPhase } = useAddPhase();

  return useMemo(() => {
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
      addStep(phaseId: string, title: string, afterStepId?: string) {
        mutateAddSteps({ phaseId, steps: [{ title }], ...(afterStepId ? { afterStepId } : {}) });
      },
      addPhase(title: string, afterPhaseId?: string, onSuccess?: () => void) {
        mutateAddPhase({ taskId, title, ...(afterPhaseId ? { afterPhaseId } : {}) }, { onSuccess });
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
  }, [taskId, edit, mutateAddSteps, mutateAddPhase]);
}

export type PlanActions = ReturnType<typeof usePlanActions>;

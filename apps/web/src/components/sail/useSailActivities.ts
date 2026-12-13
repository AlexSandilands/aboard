import type { SailActiveRun, SailAutomation } from "@repo/contracts";
import { useEffect, useState } from "react";
import { useSailOverview, useTasksById } from "~/state/queries";
import { nextHeld, sailActivities, type ActivityTask, type PillActivity, type SailActivity } from "./activity.logic";

const NO_AUTOMATIONS: SailAutomation[] = [];

/** The runs as activities, with the tasks and the catalogue their words came from. */
export function useSailActivities(runs: readonly SailActiveRun[]): {
  activities: SailActivity[];
  tasks: readonly ActivityTask[];
  automations: readonly SailAutomation[];
} {
  const automations = useSailOverview().data?.automations ?? NO_AUTOMATIONS;
  const tasks = useTasksById(runs.flatMap((run) => run.taskId ?? []));
  return { activities: sailActivities(runs, tasks, automations), tasks, automations };
}

/** `next`, except that an activity stays for its minimum time before another replaces it (`nextHeld`). */
export function useHeldActivity(next: PillActivity | null): PillActivity | null {
  const [held, setHeld] = useState(() => ({ activity: next, since: Date.now() }));
  useEffect(() => {
    const change = nextHeld(held, next, Date.now());
    if (!change) return;
    const timer = setTimeout(() => setHeld(change.held), change.waitMs);
    return () => clearTimeout(timer);
  }, [held, next]);
  return held.activity;
}

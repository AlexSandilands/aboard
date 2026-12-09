import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { launchOptionsToKeepWarm, usePrefetchSessionLaunchOptions, usePrefetchT3LaunchOptions } from "~/state/queries";
import {
  delayedTrigger,
  HOVER_PREFETCH_DELAY_MS,
  keepQueriesWarm,
  PANEL_PREFETCH_DELAY_MS,
  type OfferedLaunchDialogs,
} from "./launchPrefetch.logic";

/**
 * Put inside a menu's popup, which only mounts while the menu is open: opening the menu starts loading the launch
 * options of the T3 dialog its "New T3 Code thread…" item opens, so the dialog rarely has to wait for them.
 */
export function PrefetchT3LaunchOptions(target: { taskId: string } | { projectId: string }) {
  const prefetch = usePrefetchT3LaunchOptions();
  const id = "taskId" in target ? target.taskId : target.projectId;
  const kind = "taskId" in target ? "task" : "project";
  useEffect(() => {
    prefetch(kind === "task" ? { taskId: id } : { projectId: id });
    // `prefetch` is a new function each render; the menu opening (this mounting) is what triggers it.
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- see above
  }, [kind, id]);
  return null;
}

/** The same for the "New Claude Code / Copilot CLI session…" items: their dialog's options and the CLIs' models. */
export function PrefetchSessionLaunchOptions({ taskId }: { taskId: string }) {
  const prefetch = usePrefetchSessionLaunchOptions();
  useEffect(() => {
    prefetch(taskId);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- as above: the menu opening is the trigger
  }, [taskId]);
  return null;
}

/**
 * For the task panel: once it has stayed on the task for PANEL_PREFETCH_DELAY_MS, loads the options of the dialogs the
 * hand-off menu offers and keeps them cached while it stays open, so a dialog opened from it shows them at once.
 */
export function useKeepLaunchOptionsWarm(taskId: string, offered: OfferedLaunchDialogs, enabled = true) {
  const queryClient = useQueryClient();
  const { t3, session } = offered;
  useEffect(() => {
    if (!enabled || (!t3 && !session)) return;
    return keepQueriesWarm(queryClient, launchOptionsToKeepWarm(taskId, { t3, session }), PANEL_PREFETCH_DELAY_MS);
  }, [queryClient, taskId, t3, session, enabled]);
}

/**
 * Handlers for a hand-off menu's trigger: a pointer or focus resting on it for HOVER_PREFETCH_DELAY_MS starts loading
 * the options of the dialogs it offers, a moment before the menu opens (which prefetches too).
 */
export function usePrefetchLaunchOptionsOnHover(taskId: string, offered: OfferedLaunchDialogs) {
  const prefetchT3 = usePrefetchT3LaunchOptions();
  const prefetchSession = usePrefetchSessionLaunchOptions();
  const [trigger] = useState(() => delayedTrigger(HOVER_PREFETCH_DELAY_MS));
  const prefetch = () => {
    if (offered.t3) prefetchT3({ taskId });
    if (offered.session) prefetchSession(taskId);
  };
  useEffect(() => trigger.disarm, [trigger]);
  return {
    onPointerEnter: () => trigger.arm(prefetch),
    onPointerLeave: trigger.disarm,
    onFocus: () => trigger.arm(prefetch),
    onBlur: trigger.disarm,
  };
}

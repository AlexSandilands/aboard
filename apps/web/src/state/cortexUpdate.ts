import { CORTEX_UPDATE_PATH, type CortexUpdate } from "@repo/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useDesktopUpdate } from "~/components/desktop/useDesktopUpdate";
import { api, ApiError } from "~/lib/api";
import { toastManager } from "~/components/ui/toast";
import { queryKeys } from "./queryKeys";

/** The server looks once a day, and nothing tells the page when it did. */
const READ_EVERY_MS = 10 * 60_000;
/** While it updates itself: through the restart too, where each read fails until it is back. */
const UPDATING_EVERY_MS = 1_500;

/**
 * Whether a newer version of Cortex is out (docs/features/cortex.md#new-versions). Only for a device that can manage
 * Cortex. Pre-releases count too in a desktop app that takes them.
 */
export function useCortexUpdate(enabled = true) {
  const insiders = useDesktopUpdate()?.state.insiders === true;
  return useQuery({
    enabled,
    queryKey: [...queryKeys.cortexUpdate, insiders],
    queryFn: ({ signal }) => api<CortexUpdate>(`${CORTEX_UPDATE_PATH}${insiders ? "?insiders=1" : ""}`, { signal }),
    staleTime: 0,
    retryDelay: UPDATING_EVERY_MS,
    refetchInterval: ({ state }) => (state.data?.progress ? UPDATING_EVERY_MS : READ_EVERY_MS),
  });
}

/** Whether the last read of it didn't reach Cortex, or what is in front of it said that it isn't there. */
export const cortexIsAway = ({ failureReason }: { failureReason: Error | null }): boolean =>
  failureReason !== null && !(failureReason instanceof ApiError && failureReason.status < 500);

/** Update now. Throws, saying why, when it can't start. */
export function useStartCortexUpdate() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (version: string) => api<CortexUpdate>(CORTEX_UPDATE_PATH, { body: { version } }),
    onSuccess: (update) => {
      // An answer from before it started, still on its way, would say that nothing is going.
      void client.cancelQueries({ queryKey: queryKeys.cortexUpdate });
      client.setQueriesData<CortexUpdate>({ queryKey: queryKeys.cortexUpdate }, update);
    },
  });
}

export function useCancelCortexUpdate() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => api<void>(CORTEX_UPDATE_PATH, { method: "DELETE" }),
    onError: (error) =>
      toastManager.add({ type: "error", title: "Couldn't cancel the update", description: error.message }),
    onSettled: () => client.invalidateQueries({ queryKey: queryKeys.cortexUpdate }),
  });
}

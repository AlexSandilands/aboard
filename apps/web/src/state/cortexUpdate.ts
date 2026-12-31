import { CORTEX_UPDATE_CHECK_PATH, CORTEX_UPDATE_PATH, type CortexUpdate } from "@repo/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useDesktopUpdate } from "~/components/desktop/useDesktopUpdate";
import { api, ApiError } from "~/lib/api";
import { toastManager } from "~/components/ui/toast";
import { queryKeys } from "./queryKeys";

/** The server looks once a day, and nothing tells the page when it did. */
const READ_EVERY_MS = 10 * 60_000;
/** While it updates itself: through the restart too, where each read fails until it is back. */
const UPDATING_EVERY_MS = 1_500;

/** After a version could be installed, when the server's clock is behind this one's. */
const SETTLED_EVERY_MS = 60_000;

/** How long until the next read: sooner than usual when a version that is too new can be installed before that. */
export function nextReadMs(update: CortexUpdate | undefined, now: number): number {
  if (update?.progress) return UPDATING_EVERY_MS;
  if (!update?.upcoming) return READ_EVERY_MS;
  const left = Date.parse(update.upcoming.installableAt) - now;
  return left > 0 ? Math.min(left + 1_000, READ_EVERY_MS) : SETTLED_EVERY_MS;
}

const pathFor = (path: string, insiders: boolean) => `${path}${insiders ? "?insiders=1" : ""}`;
const useInsiders = () => useDesktopUpdate()?.state.insiders === true;

/**
 * Whether a newer version of Cortex is out (docs/features/cortex.md#new-versions). Only for a device that can manage
 * Cortex. Pre-releases count too in a desktop app that takes them.
 */
export function useCortexUpdate(enabled = true) {
  const insiders = useInsiders();
  return useQuery({
    enabled,
    queryKey: [...queryKeys.cortexUpdate, insiders],
    queryFn: ({ signal }) => api<CortexUpdate>(pathFor(CORTEX_UPDATE_PATH, insiders), { signal }),
    staleTime: 0,
    retryDelay: UPDATING_EVERY_MS,
    refetchInterval: ({ state }) => nextReadMs(state.data, Date.now()),
  });
}

/** Whether the last read of it didn't reach Cortex, or what is in front of it said that it isn't there. */
export const cortexIsAway = ({ failureReason }: { failureReason: Error | null }): boolean =>
  failureReason !== null && !(failureReason instanceof ApiError && failureReason.status < 500);

/** Check now. Throws, saying so, when GitHub doesn't answer; what it said before stays. */
export function useCheckCortexUpdate() {
  const client = useQueryClient();
  const insiders = useInsiders();
  return useMutation({
    mutationFn: () => api<CortexUpdate>(pathFor(CORTEX_UPDATE_CHECK_PATH, insiders), { method: "POST" }),
    onSuccess: (update) => {
      // A read still on its way would bring back the answer from before.
      void client.cancelQueries({ queryKey: queryKeys.cortexUpdate });
      client.setQueryData<CortexUpdate>([...queryKeys.cortexUpdate, insiders], update);
    },
  });
}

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

import { CORTEX_UPDATE_PATH, type CortexUpdate } from "@repo/contracts";
import { useQuery } from "@tanstack/react-query";
import { useDesktopUpdate } from "~/components/desktop/useDesktopUpdate";
import { api } from "~/lib/api";
import { queryKeys } from "./queryKeys";

/** The server looks once a day, and nothing tells the page when it did. */
const READ_EVERY_MS = 10 * 60_000;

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
    refetchInterval: READ_EVERY_MS,
  });
}

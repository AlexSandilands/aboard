import {
  SAIL_LIMIT_KEYS,
  type CustomAutomation,
  type OwnSailLimits,
  type SailLimits,
  type SailMachine,
  type SailPlace,
  type UpdateSailLimitsInput,
} from "@repo/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toastManager } from "~/components/ui/toast";
import { api } from "~/lib/api";
import { queryKeys } from "./queries";

/*
 * Sail on connected machines (docs/features/fleet.md#sail-on-the-machine): each machine's limits
 * and whether the board's latest settings and Pause Sail reached it. Under the overview's key, so every
 * sail.changed refetches it; fleet.changed does too (useBoardEvents). The mutations publish
 * sail.changed, so only a limit, which is pressed several times in a row, writes the reply into the cache.
 */

const enc = encodeURIComponent;

export const sailMachinesKey = [...queryKeys.sail, "fleet"] as const;

export function useSailMachines(enabled = true) {
  return useQuery({
    queryKey: sailMachinesKey,
    queryFn: ({ signal }) => api<SailMachine[]>("/api/sail/fleet", { signal }),
    enabled,
    staleTime: 10_000,
  });
}

const errorToast = (title: string) => (error: unknown) =>
  toastManager.add({
    type: "error",
    title,
    description: error instanceof Error ? error.message : String(error),
  });

/** Changes a machine's own limits; `maxConcurrent: null` puts that one back on the board's. */
export function useUpdateMachineLimits(machineId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateSailLimitsInput) =>
      api<{ limits: SailLimits; set: OwnSailLimits | null }>(`/api/sail/fleet/${enc(machineId)}/limits`, {
        method: "PUT",
        body: input,
      }),
    // The reply is the machine's whole limits: shown at once, so a second press of + counts from it.
    onSuccess: ({ limits, set }) =>
      queryClient.setQueryData<SailMachine[]>(sailMachinesKey, (machines) =>
        machines?.map((m) =>
          m.id === machineId
            ? { ...m, limits, ownLimits: SAIL_LIMIT_KEYS.filter((key) => set?.[key] !== undefined) }
            : m,
        ),
      ),
    onError: errorToast("Couldn't save the machine's limits"),
  });
}

/**
 * Where the board's automations run in each project, and why they don't now. Under the machines' key, so a machine
 * connecting or dropping refetches it as well; the next runs move with the clock.
 */
export function useSailPlaces(enabled = true) {
  return useQuery({
    queryKey: [...sailMachinesKey, "places"],
    queryFn: ({ signal }) => api<SailPlace[]>("/api/sail/places", { signal }),
    enabled,
    staleTime: 0,
    refetchInterval: 60_000,
  });
}

/** Picks the machine Orchestrate runs on in a project; null follows the project's Runs on. */
export function useSetOrchestrateMachine() {
  return useMutation({
    mutationFn: ({ projectId, machineId }: { projectId: string; machineId: string | null }) =>
      api<void>(`/api/sail/orchestrate/${enc(projectId)}/machine`, { method: "PUT", body: { machineId } }),
    onError: errorToast("Couldn't change where it runs"),
  });
}

/** Pins a scheduled custom automation to a machine (null: each project's machine). */
export function useSetAutomationMachine(automationId: string) {
  return useMutation({
    mutationFn: (machineId: string | null) =>
      api<CustomAutomation>(`/api/sail/custom/${enc(automationId)}/machine`, {
        method: "PUT",
        body: { machineId },
      }),
    onError: errorToast("Couldn't change where it runs"),
  });
}

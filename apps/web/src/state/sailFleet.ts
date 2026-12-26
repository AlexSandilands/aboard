import {
  SAIL_LIMIT_KEYS,
  SAIL_ORCHESTRATE,
  type CustomAutomation,
  type OwnSailLimits,
  type SailLimits,
  type SailMachine,
  type SailOverview,
  type SailPlace,
  type UpdateSailLimitsInput,
} from "@repo/contracts";
import { useQuery } from "@tanstack/react-query";
import { api } from "~/lib/api";
import { changeItem, patchServerCopy, serverCopyOf, shownIn } from "./optimistic";
import { queryKeys } from "./queries";
import { useAtOnce } from "./useAtOnce";

/*
 * Sail on connected machines (docs/features/fleet.md#sail-on-the-machine): each machine's limits
 * and whether the board's latest settings and Pause Sail reached it. Under the overview's key, so every
 * sail.changed refetches it; fleet.changed does too (useBoardEvents). The mutations publish
 * sail.changed, so they only show what they change until it is saved (optimistic.ts).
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

/** Changes a machine's own limits; `maxConcurrent: null` puts that one back on the board's. */
export const useUpdateMachineLimits = (machineId: string) =>
  useAtOnce<Pick<UpdateSailLimitsInput, "maxConcurrent">, { limits: SailLimits; set: OwnSailLimits | null }>(
    "Couldn't save the machine's limits",
    (client) => ({
      save: (input) => api(`/api/sail/fleet/${enc(machineId)}/limits`, { method: "PUT", body: input }),
      shows: ({ maxConcurrent }) => {
        const own = maxConcurrent !== null;
        const shown = maxConcurrent ?? serverCopyOf<SailOverview>(client, queryKeys.sail)?.engine.maxConcurrent;
        return [
          shownIn<SailMachine[]>(sailMachinesKey, (machines) =>
            changeItem(machines, machineId, (m) => ({
              ...m,
              limits: { maxConcurrent: shown ?? m.limits.maxConcurrent },
              ownLimits: SAIL_LIMIT_KEYS.filter((key) => (key === "maxConcurrent" ? own : m.ownLimits.includes(key))),
            })),
          ),
        ];
      },
      order: () => `limits:${machineId}`,
      // The reply is the machine's whole limits.
      saved: ({ limits, set }) =>
        patchServerCopy<SailMachine[]>(client, sailMachinesKey, (machines) =>
          changeItem(machines, machineId, (m) => ({
            ...m,
            limits,
            ownLimits: SAIL_LIMIT_KEYS.filter((key) => set?.[key] !== undefined),
          })),
        ),
    }),
  );

const sailPlacesKey = [...sailMachinesKey, "places"] as const;

/**
 * Where the board's automations run in each project, and why they don't now. Under the machines' key, so a machine
 * connecting or dropping refetches it as well; the next runs move with the clock.
 */
export function useSailPlaces(enabled = true) {
  return useQuery({
    queryKey: sailPlacesKey,
    queryFn: ({ signal }) => api<SailPlace[]>("/api/sail/places", { signal }),
    enabled,
    staleTime: 0,
    refetchInterval: 60_000,
  });
}

/** Picks the machine Orchestrate runs on in a project; null follows the project's Runs on. */
export const useSetOrchestrateMachine = () =>
  useAtOnce<{ projectId: string; machineId: string | null }, void>("Couldn't change where it runs", () => ({
    save: ({ projectId, machineId }) =>
      api(`/api/sail/orchestrate/${enc(projectId)}/machine`, { method: "PUT", body: { machineId } }),
    // Only the choice: where that puts it, and what it waits for, is the server's to say.
    shows: ({ projectId, machineId }) => [
      shownIn<SailPlace[]>(sailPlacesKey, (places) =>
        places.map((place) =>
          place.automation === SAIL_ORCHESTRATE && place.projectId === projectId
            ? { ...place, picked: machineId }
            : place,
        ),
      ),
    ],
    order: ({ projectId }) => `orchestrate:${projectId}`,
  }));

/** Pins a scheduled custom automation to a machine (null: each project's machine). */
export const useSetAutomationMachine = (automationId: string) =>
  useAtOnce<string | null, CustomAutomation>("Couldn't change where it runs", () => ({
    save: (machineId) => api(`/api/sail/custom/${enc(automationId)}/machine`, { method: "PUT", body: { machineId } }),
    shows: (machineId) => [
      shownIn<CustomAutomation[]>(queryKeys.customAutomations, (list) =>
        changeItem(list, automationId, (automation) => ({ ...automation, machineId })),
      ),
    ],
    order: () => `automation-machine:${automationId}`,
  }));

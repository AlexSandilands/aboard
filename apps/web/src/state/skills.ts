import type {
  BoardSkill,
  MachineSkillSync,
  SaveSkillInput,
  SetMachineSkillInput,
  SyncMachineSkillsInput,
} from "@repo/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toastManager } from "~/components/ui/toast";
import { api } from "~/lib/api";
import { queryKeys } from "./queries";

/*
 * The board's skills (Settings › Agents › Skills, docs/features/agent-sessions.md#skills): the list Cortex holds, and
 * how each machine stands with it. A change publishes `skills.changed`, and a sync starting or ending `fleet.changed`;
 * useBoardEvents refetches these on them, so the mutations here only put in what they answer.
 */

/** Each machine's sync and choices: under the fleet's key, so a sync starting or ending refetches it. */
export const skillSyncKey = [...queryKeys.fleet, "skills"] as const;

const enc = encodeURIComponent;

const failed = (title: string) => (error: unknown) =>
  toastManager.add({ type: "error", title, description: error instanceof Error ? error.message : String(error) });

export function useSkillLibrary(enabled = true) {
  return useQuery({
    queryKey: queryKeys.skillLibrary,
    queryFn: ({ signal }) => api<BoardSkill[]>("/api/skill-library", { signal }),
    enabled,
  });
}

export function useSkillSync(enabled = true) {
  return useQuery({
    queryKey: skillSyncKey,
    queryFn: ({ signal }) => api<MachineSkillSync[]>("/api/skill-sync", { signal }),
    enabled,
  });
}

/** Adds a skill. Errors (a name taken, no name) are the caller's to show, in its dialog. */
export function useAddSkill() {
  return useMutation({
    mutationFn: (input: SaveSkillInput) => api<BoardSkill>("/api/skill-library", { method: "POST", body: input }),
  });
}

export function useUpdateSkill() {
  return useMutation({
    mutationFn: ({ name, body }: { name: string; body: string }) =>
      api<BoardSkill>(`/api/skill-library/${enc(name)}`, { method: "PUT", body: { body } }),
    onError: failed("Couldn't save the skill"),
  });
}

export function useRemoveSkill() {
  return useMutation({
    mutationFn: (name: string) => api<void>(`/api/skill-library/${enc(name)}`, { method: "DELETE" }),
    onError: failed("Couldn't delete the skill"),
  });
}

const putSync = (queryClient: ReturnType<typeof useQueryClient>, sync: MachineSkillSync) =>
  queryClient.setQueryData<MachineSkillSync[]>(skillSyncKey, (list) =>
    list?.map((entry) => (entry.machineId === sync.machineId ? sync : entry)),
  );

/** Default, off or the machine's own text, for one skill on one machine. */
export function useSetMachineSkill() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ machineId, name, ...input }: SetMachineSkillInput & { machineId: string; name: string }) =>
      api<MachineSkillSync>(`/api/skill-sync/${enc(machineId)}/skills/${enc(name)}`, { method: "PUT", body: input }),
    onSuccess: (sync) => putSync(queryClient, sync),
    onError: failed("Couldn't change the skill on the machine"),
  });
}

/** Sync now, with Overwrite for the skills named. Resolves once the machine answered. */
export function useSyncMachineSkills() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ machineId, ...input }: SyncMachineSkillsInput & { machineId: string }) =>
      api<MachineSkillSync>(`/api/skill-sync/${enc(machineId)}/sync`, { method: "POST", body: input }),
    onSuccess: (sync) => putSync(queryClient, sync),
    onError: failed("Couldn't sync the skills"),
  });
}

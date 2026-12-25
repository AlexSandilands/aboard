import type {
  BoardSkill,
  KeepMachineSkillInput,
  MachineSkillSync,
  SaveSkillInput,
  SyncMachineSkillsInput,
} from "@repo/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toastManager } from "~/components/ui/toast";
import { api } from "~/lib/api";
import { queryKeys } from "./queries";

/*
 * The board's skills (Settings › Skills, docs/features/mcp.md#the-boards-skills): the list Cortex holds, and
 * how each machine stands with it. A change publishes `skills.changed`, and a sync starting or ending `fleet.changed`;
 * useBoardEvents refetches these on them, so the mutations here only put in what they answer.
 */

/** Each machine's sync: under the fleet's key, so a sync starting or ending refetches it. */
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

/** On or off, on every machine: the switch moves at once, and back when it is refused. */
export function useSwitchSkill() {
  const queryClient = useQueryClient();
  const put = (name: string, on: boolean) =>
    queryClient.setQueryData<BoardSkill[]>(queryKeys.skillLibrary, (list) =>
      list?.map((skill) => (skill.name === name ? { ...skill, on } : skill)),
    );
  return useMutation({
    mutationFn: ({ name, on }: { name: string; on: boolean }) =>
      api<BoardSkill>(`/api/skill-library/${enc(name)}/switch`, { method: "PUT", body: { on } }),
    onMutate: ({ name, on }) => put(name, on),
    onError: (error, { name, on }) => {
      put(name, !on);
      failed("Couldn't switch the skill")(error);
    },
  });
}

/** Keep that version: the copy changed on the machine, in the agent app named, becomes the skill for every machine. */
export function useKeepMachineSkill() {
  return useMutation({
    mutationFn: ({ machineId, name, ...input }: KeepMachineSkillInput & { machineId: string; name: string }) =>
      api<BoardSkill>(`/api/skill-sync/${enc(machineId)}/skills/${enc(name)}/keep`, { method: "POST", body: input }),
    onError: failed("Couldn't keep that version"),
  });
}

/** Sync now, on every machine given. Resolves once each has answered. */
export function useSyncEveryMachine() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (machineIds: readonly string[]) =>
      Promise.all(
        machineIds.map(async (machineId) =>
          putSync(
            queryClient,
            await api<MachineSkillSync>(`/api/skill-sync/${enc(machineId)}/sync`, { method: "POST", body: {} }),
          ),
        ),
      ),
    onError: failed("Couldn't sync the skills"),
  });
}

/** Sync now on one machine, with the server's version of the skills named put over what was changed there. Resolves once the machine answered. */
export function useSyncMachineSkills() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ machineId, ...input }: SyncMachineSkillsInput & { machineId: string }) =>
      api<MachineSkillSync>(`/api/skill-sync/${enc(machineId)}/sync`, { method: "POST", body: input }),
    onSuccess: (sync) => putSync(queryClient, sync),
    onError: failed("Couldn't sync the skills"),
  });
}

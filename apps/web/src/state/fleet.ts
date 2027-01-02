import {
  BRAND,
  editChecklist,
  machineT3Ready,
  type ConnectMachineT3Response,
  type Machine,
  type MachineBoardAccess,
  type MachineCheckoutCheck,
  type MachineFixesResponse,
  type MachineFixId,
  type MachineFolderSuggestions,
  type StartMachineFixInput,
  type MachineProjectView,
  type MachineProjectsView,
  type MachineProjectT3,
  type MachineProviders,
  type MachineProvidersResponse,
  type ProviderId,
  type QuietProviderInput,
  type ProviderReportPart,
  type RescanMachineProvidersInput,
  type SetMachineCliPathInput,
  type FleetResponse,
  type ProjectChecklistView,
  type ReplaceMachineInput,
  type SetMachineTrustInput,
  type SetPassesOnYesInput,
  type UpdateMachineInput,
  userMcpServers,
} from "@repo/contracts";
import { providerBoardNames, setPastedMcpName } from "~/lib/serverRole";
import {
  mergeMachineEntries,
  type McpPlaces,
  type PlacedUserMcp,
  userMcpOver,
} from "~/components/settings/agents/machineProviders.logic";
import {
  keepPreviousData,
  type MutationOptions,
  type QueryClient,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect } from "react";
import { checklistInput, type ChecklistEdit } from "~/components/settings/projects/projectChecklist.logic";
import { machineColorOf, type NamedMachine } from "~/components/sessions/machineTone";
import { toastManager } from "~/components/ui/toast";
import { api } from "~/lib/api";
import { type AtOnce, changeItem, serverCopyOf, shownIn, withValues } from "./optimistic";
import { queryKeys, useSettingsSelect } from "./queries";
import { useAtOnce } from "./useAtOnce";

/*
 * The machines this board is connected to (Settings › Cortex). Every change publishes
 * `fleet.changed`, and useBoardEvents refetches the list on it, so the mutations here don't touch its cache. The
 * settings of a machine show at once (optimistic.ts); what asks something of one waits for its answer.
 */

const enc = encodeURIComponent;
const NO_MACHINES: readonly Machine[] = [];

export const fleetQuery = {
  queryKey: queryKeys.fleet,
  queryFn: ({ signal }: { signal: AbortSignal }) => api<FleetResponse>("/api/fleet", { signal }),
};

/** `enabled` false reads nothing (a card whose task no machine holds), sharing the cache with every other reader. */
export function useFleet(enabled = true) {
  return useQuery({ ...fleetQuery, enabled });
}

/** What `select` makes of the machines, for what is on every card or row: it draws again only when that changes. */
export function useFleetSelect<T>(select: (machines: readonly Machine[]) => T): T {
  const { data } = useQuery({ ...fleetQuery, select: (fleet) => select(fleet.machines) });
  return data ?? select(NO_MACHINES);
}

/** Whether the list of machines is there, so one that isn't on it was removed. */
export const useFleetLoaded = (): boolean => useQuery({ ...fleetQuery, select: () => true }).data ?? false;

/** A machine's colour for `machineTone` (`machineColorOf`); undefined until the machines have loaded. */
export const useMachineColor = (named: NamedMachine): number | null | undefined =>
  useQuery({ ...fleetQuery, select: ({ machines }) => machineColorOf(machines, named) }).data;

/**
 * Whether T3 Code is ready for the board's model pickers: the board has no T3 Code of its own, so it is when a connected
 * machine's is (machineT3Ready), and its models are read from that machine.
 */
export function useMachineT3Ready(enabled = true): boolean {
  return useFleet(enabled).data?.machines.some(machineT3Ready) ?? false;
}

const failed = (title: string) => (error: unknown) =>
  toastManager.add({ type: "error", title, description: error instanceof Error ? error.message : String(error) });

const shownOnMachine = (id: string, change: (machine: Machine) => Machine) =>
  shownIn<FleetResponse>(queryKeys.fleet, (fleet) => ({
    ...fleet,
    machines: changeItem(fleet.machines, id, change),
  }));

export const useUpdateMachine = () =>
  useAtOnce<UpdateMachineInput & { id: string }, Machine>("Couldn't save the machine", () => ({
    save: ({ id, ...input }) => api(`/api/fleet/${enc(id)}`, { method: "PATCH", body: input }),
    shows: ({ id, ...input }) => [shownOnMachine(id, (machine) => withValues(machine, input))],
    order: ({ id }) => `machine:${id}`,
  }));

/** The machine's trust level. The server refuses this computer's own runner, which is always trusted. */
export const useSetMachineTrust = () =>
  useAtOnce<SetMachineTrustInput & { id: string }, Machine>("Couldn't change the machine's trust", () => ({
    save: ({ id, ...input }) => api(`/api/fleet/${enc(id)}/trust`, { method: "PUT", body: input }),
    shows: ({ id, trust }) => [shownOnMachine(id, (machine) => ({ ...machine, trust }))],
    order: ({ id }) => `machine:${id}`,
  }));

/** Lets the machine's agents pass on your yes to a task, or stops it (ADR 0056). */
export const useSetPassesOnYes = () =>
  useAtOnce<SetPassesOnYesInput & { id: string }, Machine>("Couldn't change what the machine's agents can do", () => ({
    save: ({ id, ...input }) => api(`/api/fleet/${enc(id)}/pass-on-yes`, { method: "PUT", body: input }),
    shows: ({ id, passesOnYes }) => [shownOnMachine(id, (machine) => ({ ...machine, passesOnYes }))],
    order: ({ id }) => `machine:${id}`,
  }));

export function useRemoveMachine() {
  return useMutation({
    mutationFn: (id: string) => api<void>(`/api/fleet/${enc(id)}`, { method: "DELETE" }),
    onError: failed("Couldn't remove the machine"),
  });
}

/** Puts a new install in the place of a wiped machine, `id`. The confirmation shows a refusal itself. */
export function useReplaceMachine() {
  return useMutation({
    mutationFn: ({ id, ...input }: ReplaceMachineInput & { id: string }) =>
      api<Machine>(`/api/fleet/${enc(id)}/replace`, { method: "POST", body: input }),
  });
}

/** Checks the machine now. */
export function useCheckMachine() {
  return useMutation({
    mutationFn: (id: string) => api<Machine>(`/api/fleet/${enc(id)}/check`, { method: "POST" }),
    onError: failed("Couldn't check the machine"),
  });
}

/** Runs every project's checks on the machine now; the results arrive with `fleet.changed`. */
export function useRunMachineProjectChecks() {
  return useMutation({
    mutationFn: (id: string) => api<void>(`/api/fleet/${enc(id)}/project-checks`, { method: "POST" }),
    onError: failed("Couldn't run the project checks"),
  });
}

/** Checks again now what the machine is ready for: its status. */
export function useCheckMachineReadiness() {
  return useMutation({
    mutationFn: (id: string) => api<Machine>(`/api/fleet/${enc(id)}/readiness`, { method: "POST" }),
    onError: failed("Couldn't check the machine"),
  });
}

/** Asks the machine to update to this board's version; `now` doesn't wait for its runs. */
export function useRequestMachineUpdate() {
  return useMutation({
    mutationFn: ({ id, now }: { id: string; now: boolean }) =>
      api<Machine>(`/api/fleet/${enc(id)}/update`, { method: "POST", body: { now } }),
    onError: failed("Couldn't ask the machine to update"),
  });
}

/**
 * Connects the machine's own T3 Code with a pairing link or token made there. The T3 part shows a failure itself, so
 * this raises no toast.
 */
export function useConnectMachineT3() {
  return useMutation({
    mutationFn: ({ id, value }: { id: string; value: string }) =>
      api<ConnectMachineT3Response>(`/api/fleet/${enc(id)}/t3/connect`, { method: "POST", body: { value } }),
  });
}

// --- Each project's folder on a machine (docs/features/fleet.md#projects-on-a-machine) ---

/**
 * The board's projects with a repository and their checkout on the machine. Under the machines key, so
 * `fleet.changed` (a check, a set-up, a clone's progress) refetches it.
 */
export function useMachineProjects(machineId: string | null) {
  return useQuery({ ...machineProjectsQuery(machineId ?? ""), enabled: machineId !== null });
}

/** The cache key of a machine's Projects view. */
export const machineProjectsKey = (machineId: string) => [...queryKeys.fleet, machineId, "projects"];

const machineProjectsQuery = (machineId: string) => ({
  queryKey: machineProjectsKey(machineId),
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    api<MachineProjectsView>(`/api/fleet/${enc(machineId)}/projects`, { signal }),
});

/**
 * The project's checkout on each of the machines, as useMachineProjects reads it (one cache entry per machine, shared
 * with the machine's card): undefined for a machine still loading, or one that can't say.
 */
export function useProjectCheckouts(
  projectId: string | undefined,
  machineIds: readonly string[],
  enabled = true,
): { checkoutOf: (machineId: string) => MachineProjectView | undefined; loading: (machineId: string) => boolean } {
  const on = enabled && projectId !== undefined;
  const results = useQueries({
    queries: machineIds.map((id) => ({ ...machineProjectsQuery(id), enabled: on })),
  });
  const byMachine = new Map<string, MachineProjectView | undefined>();
  const pending = new Set<string>();
  machineIds.forEach((id, i) => {
    const result = results[i];
    const view = result?.data;
    if (on && !view && result?.isPending) pending.add(id);
    // A machine that can't be asked now still says where the project was, from the board's map (seenAt).
    byMachine.set(id, view ? view.projects.find((p) => p.projectId === projectId) : undefined);
  });
  return { checkoutOf: (machineId) => byMachine.get(machineId), loading: (machineId) => pending.has(machineId) };
}

/**
 * The fixes asked of the machine (its card's Fix menu), running or ended. Under the machines key, so `fleet.changed`
 * (a fix starting or ending) refetches it.
 */
export function useMachineFixes(machineId: string, enabled: boolean) {
  return useQuery({
    queryKey: [...queryKeys.fleet, machineId, "fixes"],
    queryFn: ({ signal }) => api<MachineFixesResponse>(`/api/fleet/${enc(machineId)}/fixes`, { signal }),
    enabled,
  });
}

/** Starts a fix on the machine; the card follows it. */
export function useStartMachineFix() {
  return useMutation({
    mutationFn: ({ machineId, ...input }: StartMachineFixInput & { machineId: string }) =>
      api<void>(`/api/fleet/${enc(machineId)}/fixes`, { method: "POST", body: input }),
    onError: failed("Couldn't start the fix"),
  });
}

/** Stops a fix still running, or forgets one that ended. */
export function useDismissMachineFix() {
  return useMutation({
    mutationFn: ({ machineId, fix }: { machineId: string; fix: MachineFixId }) =>
      api<void>(`/api/fleet/${enc(machineId)}/fixes/${enc(fix)}`, { method: "DELETE" }),
    onError: failed("Couldn't stop the fix"),
  });
}

/** Clones of the project found on the machine. Apart from the machines key: the machine walks its home folder for it. */
export function useMachineFolderSuggestions(machineId: string, projectId: string, enabled: boolean) {
  return useQuery({
    queryKey: ["machineFolderSuggestions", machineId, projectId],
    queryFn: ({ signal }) =>
      api<MachineFolderSuggestions>(`/api/fleet/${enc(machineId)}/projects/${enc(projectId)}/suggestions`, {
        signal,
      }),
    enabled,
    staleTime: 60_000,
    retry: false,
  });
}

/** What the machine makes of a folder typed for the project, as the user types (the caller debounces `path`). */
export function useMachineFolderCheck(machineId: string, projectId: string, path: string, enabled: boolean) {
  return useQuery({
    queryKey: ["machineFolderCheck", machineId, projectId, path],
    queryFn: ({ signal }) =>
      api<MachineCheckoutCheck>(`/api/fleet/${enc(machineId)}/projects/${enc(projectId)}/check`, {
        method: "POST",
        body: { path },
        signal,
      }),
    enabled: enabled && path.trim() !== "",
    staleTime: 5_000,
    retry: false,
    placeholderData: keepPreviousData,
  });
}

/** Makes the folder the project's checkout on the machine. The dialog shows a refusal itself. */
export function useSetMachineCheckout() {
  return useMutation({
    mutationFn: ({ machineId, projectId, path }: { machineId: string; projectId: string; path: string }) =>
      api<MachineCheckoutCheck>(`/api/fleet/${enc(machineId)}/projects/${enc(projectId)}`, {
        method: "PUT",
        body: { path },
      }),
  });
}

/** Starts a clone on the machine; the Projects part follows it. The dialog shows a refusal itself. */
export function useCloneMachineProject() {
  return useMutation({
    mutationFn: ({
      machineId,
      projectId,
      path,
      url,
    }: {
      machineId: string;
      projectId: string;
      path: string;
      url: string;
    }) =>
      api<void>(`/api/fleet/${enc(machineId)}/projects/${enc(projectId)}/clone`, {
        method: "POST",
        body: { path, url },
      }),
  });
}

/** Cancels a clone still going, or forgets one that failed. */
export function useDismissMachineClone() {
  return useMutation({
    mutationFn: ({ machineId, projectId }: { machineId: string; projectId: string }) =>
      api<void>(`/api/fleet/${enc(machineId)}/projects/${enc(projectId)}/clone`, { method: "DELETE" }),
    onError: failed("Couldn't stop the clone"),
  });
}

/**
 * Whether the machine's own T3 Code has the project's checkout there. Apart from the machines key, which every clone's
 * progress refetches: each read has the machine list its T3 projects and run git in their folders. `t3State` (the
 * machine's T3 Code as last reported) is in the key, so connecting it there reads this again.
 */
export function useMachineProjectT3(
  machineId: string,
  projectId: string,
  options: { enabled: boolean; t3State: string | null; folder?: string | null },
) {
  return useQuery({ ...machineProjectT3Query(machineId, projectId, options), enabled: options.enabled });
}

const machineProjectT3Query = (
  machineId: string,
  projectId: string,
  { t3State, folder }: { t3State: string | null; folder?: string | null },
) => ({
  // The checkout's folder too: another folder is matched afresh on the machine, so the old answer doesn't stand.
  queryKey: ["machineProjectT3", machineId, projectId, t3State, folder ?? null],
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    api<MachineProjectT3>(`/api/fleet/${enc(machineId)}/projects/${enc(projectId)}/t3`, { signal }),
  staleTime: 30_000,
  retry: false,
  // No previous answer while a new key loads: it was another folder's, or another state of T3 Code's.
});

/** The same of several machines, for choosing among them: undefined for one that isn't asked or couldn't say. */
export function useProjectT3On(
  projectId: string,
  machines: ReadonlyArray<Pick<Machine, "id" | "t3">>,
): { t3Of: (machineId: string) => MachineProjectT3 | undefined; loading: (machineId: string) => boolean } {
  const results = useQueries({
    queries: machines.map((m) => machineProjectT3Query(m.id, projectId, { t3State: m.t3?.state ?? null })),
  });
  const at = (machineId: string) => results[machines.findIndex((m) => m.id === machineId)];
  return { t3Of: (machineId) => at(machineId)?.data, loading: (machineId) => at(machineId)?.isPending ?? false };
}

/** Adds the project's checkout to the machine's T3 Code; the row shows the answer, a refusal as a toast. */
export function useAddMachineProjectToT3() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ machineId, projectId }: { machineId: string; projectId: string }) =>
      api<MachineProjectT3>(`/api/fleet/${enc(machineId)}/projects/${enc(projectId)}/t3`, { method: "POST" }),
    onSuccess: (answer, { machineId, projectId }) => {
      queryClient.setQueriesData<MachineProjectT3>({ queryKey: ["machineProjectT3", machineId, projectId] }, answer);
    },
    onError: failed("Couldn't add it to T3 Code"),
  });
}

/** The settings target of a machine: the Cortex page opens with it picked. */
export const machineAnchor = (id: string) => `server.fleet.machine.${id}` as const;

/** The same, with the window that connects its T3 Code open. */
export const machineT3Anchor = (id: string) => `${machineAnchor(id)}.t3` as const;

// --- A project's checklist on each machine (docs/features/fleet.md#a-projects-checklist) ---

/**
 * The project's checklist, how its agent run stands and each machine's last results. Under the machines key: the
 * runs and the agent publish `fleet.changed`, which refetches it.
 */
export const projectChecklistKey = (projectId: string) => [...queryKeys.fleet, "checklist", projectId] as const;

export function useProjectChecklist(projectId: string) {
  return useQuery({
    queryKey: projectChecklistKey(projectId),
    queryFn: ({ signal }) => api<ProjectChecklistView>(`/api/projects/${enc(projectId)}/checklist`, { signal }),
  });
}

/**
 * Starts something the checklist shows: proposing checks, or running them. The route answers with the whole view, which
 * can be older than an edit saved meanwhile, so it is read again instead; the button is busy until then.
 */
export const checklistActionOptions = (
  client: QueryClient,
  projectId: string,
  action: "generate" | "run",
): MutationOptions<ProjectChecklistView> => ({
  mutationFn: () =>
    api<ProjectChecklistView>(`/api/projects/${enc(projectId)}/checklist/${action}`, { method: "POST" }),
  onSuccess: () => readChecklist(client, projectId),
  onError: failed(action === "run" ? "Couldn't run the checks" : "Couldn't propose checks"),
});

/** Reads the checklist again, giving up a read that began before this. */
const readChecklist = (client: QueryClient, projectId: string) =>
  client.invalidateQueries({ queryKey: projectChecklistKey(projectId), exact: true });

/** Saves an edit to the checklist. */
export const useSaveProjectChecklist = (projectId: string) =>
  useAtOnce("Couldn't save the checklist", (client) => checklistWrite(client, projectId));

/** The list each edit that adds a check was saved as. */
const addedTo = new WeakMap<ChecklistEdit, ProjectChecklistView["checklist"]>();

/**
 * The server takes the whole list, so it is built from what it has when the edit is sent: one made while an earlier one
 * was still being saved has that in it, and nothing of one that was refused.
 */
export const checklistWrite = (
  client: QueryClient,
  projectId: string,
): Omit<AtOnce<ChecklistEdit, ProjectChecklistView>, "failed"> => ({
  save: async (edit) => {
    const path = `/api/projects/${enc(projectId)}/checklist`;
    const saved =
      serverCopyOf<ProjectChecklistView>(client, projectChecklistKey(projectId)) ??
      (await api<ProjectChecklistView>(path));
    const view = await api<ProjectChecklistView>(path, {
      method: "PUT",
      body: checklistInput(saved.checklist, edit),
    });
    if (edit.adds) addedTo.set(edit, view.checklist);
    return view;
  },
  shows: (edit) => [
    shownIn<ProjectChecklistView>(projectChecklistKey(projectId), (view) => {
      // The server gives a new check its id, so it shows once that is known.
      if (edit.adds) return addedTo.has(edit) ? { ...view, checklist: addedTo.get(edit)! } : view;
      // Every check has its id, so none is made up here.
      const checklist = editChecklist(view.checklist, checklistInput(view.checklist, edit), () => "");
      return { ...view, checklist };
    }),
  ],
  order: () => `checklist:${projectId}`,
  // How the checks do on each machine.
  saved: () => void readChecklist(client, projectId),
});

export const useProposeProjectChecklist = (projectId: string) =>
  useMutation(checklistActionOptions(useQueryClient(), projectId, "generate"));

export const useRunProjectChecks = (projectId: string) =>
  useMutation(checklistActionOptions(useQueryClient(), projectId, "run"));

// --- Each machine's agent CLIs, their models and plan limits (docs/features/plan-limits.md) ---

/**
 * Every machine's report of `parts`, as it said just now or last said. Cortex serves a fresh stored report without
 * asking, so reading it each time Settings or Stats opens is cheap; `machineProviders.changed` and `fleet.changed`
 * refetch it.
 */
export function useMachineProviders(parts: readonly ProviderReportPart[], enabled = true) {
  const key = parts.join(",");
  return useQuery({
    queryKey: [...queryKeys.machineProviders, key],
    queryFn: ({ signal }) => api<MachineProvidersResponse>(`/api/fleet/providers?parts=${enc(key)}`, { signal }),
    enabled,
    placeholderData: keepPreviousData,
  });
}

/**
 * The user's own MCP servers tool rules name, and what each provider switched on has of them on a machine the work can go
 * to (userMcpOver). Asks nothing for rules that name none.
 */
export function useUserMcp(rules: readonly string[], places: McpPlaces): PlacedUserMcp {
  const providers = useSettingsSelect((s) => s.providers) ?? [];
  const servers = userMcpServers(rules, BRAND.id);
  const reports = useMachineProviders(["userMcp"], servers.length > 0).data?.machines ?? [];
  return userMcpOver(providers, reports, servers, places);
}

/**
 * Reads every connected machine again past its caches, or only `machineId`. Resolves once they answered or the wait
 * for them ran out (the answer says which); the stored reports publish `machineProviders.changed`.
 */
export function useRescanMachineProviders() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: RescanMachineProvidersInput) =>
      api<MachineProvidersResponse>("/api/fleet/providers/rescan", { method: "POST", body: input }),
    // A machine that didn't answer stores nothing, so no event says so: its card learns it from this answer.
    onSuccess: (answer) => mergeMachineProviders(queryClient, answer.machines),
    onError: failed("Couldn't rescan"),
  });
}

/** Where one provider's CLI is on one machine; null looks it up on PATH there. Answers that machine's new report. */
export function useSetMachineCliPath() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ machineId, ...input }: SetMachineCliPathInput & { machineId: string }) =>
      api<MachineProviders>(`/api/fleet/${enc(machineId)}/cli-path`, { method: "PUT", body: input }),
    onSuccess: (entry) => mergeMachineProviders(queryClient, [entry]),
    onError: failed("Couldn't save the CLI path"),
  });
}

/** Each machine's board access (docs/features/mcp.md#board-access), under the machines key: `fleet.changed` refetches it. */
const boardAccessKey = [...queryKeys.fleet, "board-access"] as const;

export function useBoardAccess(enabled = true) {
  return useQuery({
    enabled,
    queryKey: boardAccessKey,
    queryFn: ({ signal }) => api<MachineBoardAccess[]>("/api/fleet/board-access", { signal }),
  });
}

/** Keeps what copied prompts call the board (pastedMcpName) as the machines' own CLIs have it. */
export function usePastedMcpName() {
  const access = useBoardAccess().data;
  useEffect(() => {
    if (access) setPastedMcpName(providerBoardNames(access));
  }, [access]);
}

/** Connects one provider on one machine to the board. What failed there is in the answer, which its row shows. */
export function useConnectBoard() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ machineId, provider }: { machineId: string; provider: ProviderId }) =>
      api<MachineBoardAccess>(`/api/fleet/${enc(machineId)}/providers/${enc(provider)}/board`, { method: "POST" }),
    onSuccess: (machine) => putBoardAccess(queryClient, machine),
    onError: failed("Couldn't connect it to the board"),
  });
}

/** Don't remind me of one trouble with a provider on a machine, or reminding of it again. */
export function useQuietProvider() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ machineId, provider, ...body }: { machineId: string; provider: ProviderId } & QuietProviderInput) =>
      api<MachineBoardAccess>(`/api/fleet/${enc(machineId)}/providers/${enc(provider)}/board`, {
        method: "PATCH",
        body: body satisfies QuietProviderInput,
      }),
    onSuccess: (machine) => putBoardAccess(queryClient, machine),
    onError: failed("Couldn't save that"),
  });
}

const putBoardAccess = (queryClient: QueryClient, machine: MachineBoardAccess) =>
  queryClient.setQueryData<MachineBoardAccess[]>(boardAccessKey, (list) =>
    list?.map((entry) => (entry.machineId === machine.machineId ? machine : entry)),
  );

/** Writes fresh answers into every cached read of the reports, each part it carries over the one cached. */
function mergeMachineProviders(queryClient: QueryClient, fresh: readonly MachineProviders[]) {
  queryClient.setQueriesData<MachineProvidersResponse>({ queryKey: queryKeys.machineProviders }, (cached) =>
    cached ? { machines: mergeMachineEntries(cached.machines, fresh) } : cached,
  );
}

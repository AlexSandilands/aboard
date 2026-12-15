import {
  HOSTED_RUNNER_PAIRING_PATH,
  HOSTED_RUNNER_PATH,
  type ConnectMachineInput,
  type ConnectMachineResult,
  type ConnectMachineT3Response,
  type HostedRunnerPairingCode,
  type HostedRunnerStatus,
  type UpdateHostedRunnerInput,
  type LocalBoardChange,
  type Machine,
  type MachineBoardInput,
  type MachineCheckoutCheck,
  type MachineFixesResponse,
  type MachineFixId,
  type MachineFolderSuggestions,
  type StartMachineFixInput,
  type MachineProjectView,
  type MachineProjectsView,
  type MachineProjectT3,
  type FleetResponse,
  type ProjectChecklistView,
  type ReplaceMachineInput,
  type SetProjectChecklistInput,
  type UpdateMachineInput,
} from "@repo/contracts";
import { keepPreviousData, useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { create } from "zustand";
import { toastManager } from "~/components/ui/toast";
import { ApiError, api } from "~/lib/api";
import { queryKeys } from "./queries";

/*
 * The machines this board is connected to (Settings › Integrations › Fleet). Every change publishes
 * `fleet.changed`, and useBoardEvents refetches the list on it, so the mutations here don't touch its cache.
 */

const enc = encodeURIComponent;

/** `enabled` false reads nothing (a card whose task no machine holds), sharing the cache with every other reader. */
export function useFleet(enabled = true) {
  return useQuery({
    queryKey: queryKeys.fleet,
    queryFn: ({ signal }) => api<FleetResponse>("/api/fleet", { signal }),
    enabled,
  });
}

const failed = (title: string) => (error: unknown) =>
  toastManager.add({ type: "error", title, description: error instanceof Error ? error.message : String(error) });

/** Connects a machine. The add dialog shows a failure itself, so this raises no toast. */
export function useConnectMachine() {
  return useMutation({
    mutationFn: (input: ConnectMachineInput) =>
      api<ConnectMachineResult>("/api/fleet", { method: "POST", body: input }),
  });
}

export function useDismissMachineInstall() {
  return useMutation({
    mutationFn: (id: string) => api<void>(`/api/fleet/installs/${enc(id)}`, { method: "DELETE" }),
    onError: failed("Couldn't dismiss the install"),
  });
}

export function useUpdateMachine() {
  return useMutation({
    mutationFn: ({ id, ...input }: UpdateMachineInput & { id: string }) =>
      api<Machine>(`/api/fleet/${enc(id)}`, { method: "PATCH", body: input }),
    onError: failed("Couldn't save the machine"),
  });
}

export function useRemoveMachine() {
  return useMutation({
    mutationFn: (id: string) => api<void>(`/api/fleet/${enc(id)}`, { method: "DELETE" }),
    onError: failed("Couldn't remove the machine"),
  });
}

/**
 * Changes a board on the machine's own computer (ADR 0037). Where it was asked shows a refusal itself, so this raises no
 * toast; the list follows with `fleet.changed`.
 */
export function useChangeMachineBoard() {
  return useMutation({
    mutationFn: ({ id, change }: { id: string; change: LocalBoardChange }) =>
      api<Machine>(`/api/fleet/${enc(id)}/local-boards`, { method: "POST", body: change }),
  });
}

/** Whether the machine works for a board of this server, and what the board asks of its limits for itself. */
export function useSetMachineBoard() {
  return useMutation({
    mutationFn: ({ id, boardId, ...input }: MachineBoardInput & { id: string; boardId: string }) =>
      api<Machine>(`/api/fleet/${enc(id)}/boards/${enc(boardId)}`, { method: "PUT", body: input }),
    onError: failed("Couldn't change what the machine does for the board"),
  });
}

/** Puts a new install in the place of a wiped machine, `id`. The confirmation shows a refusal itself. */
export function useReplaceMachine() {
  return useMutation({
    mutationFn: ({ id, ...input }: ReplaceMachineInput & { id: string }) =>
      api<Machine>(`/api/fleet/${enc(id)}/replace`, { method: "POST", body: input }),
  });
}

/** Tries every route to the machine now. */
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

/** Checks again now what the machine is ready for: the ssh login sessions there need, and its status. */
export function useCheckMachineReadiness() {
  return useMutation({
    mutationFn: (id: string) => api<Machine>(`/api/fleet/${enc(id)}/readiness`, { method: "POST" }),
    onError: failed("Couldn't check the machine"),
  });
}

/** Pairs again with a machine that dropped this board. */
export function useRepairMachine() {
  return useMutation({
    mutationFn: ({ id, code }: { id: string; code: string }) =>
      api<Machine>(`/api/fleet/${enc(id)}/pair`, { method: "POST", body: { code } }),
    onError: failed("Couldn't pair with the machine"),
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
    byMachine.set(id, view && !view.blocked ? view.projects.find((p) => p.projectId === projectId) : undefined);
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
export function useMachineFolderSuggestions(machineId: string, projectId: string) {
  return useQuery({
    queryKey: ["machineFolderSuggestions", machineId, projectId],
    queryFn: ({ signal }) =>
      api<MachineFolderSuggestions>(`/api/fleet/${enc(machineId)}/projects/${enc(projectId)}/suggestions`, {
        signal,
      }),
    staleTime: 60_000,
    retry: false,
  });
}

/** What the machine makes of a folder typed for the project, as the user types (the caller debounces `path`). */
export function useMachineFolderCheck(machineId: string, projectId: string, path: string) {
  return useQuery({
    queryKey: ["machineFolderCheck", machineId, projectId, path],
    queryFn: ({ signal }) =>
      api<MachineCheckoutCheck>(`/api/fleet/${enc(machineId)}/projects/${enc(projectId)}/check`, {
        method: "POST",
        body: { path },
        signal,
      }),
    enabled: path.trim() !== "",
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
  return useQuery({
    // The checkout's folder too: another folder is matched afresh on the machine, so the old answer doesn't stand.
    queryKey: ["machineProjectT3", machineId, projectId, options.t3State, options.folder ?? null],
    queryFn: ({ signal }) =>
      api<MachineProjectT3>(`/api/fleet/${enc(machineId)}/projects/${enc(projectId)}/t3`, { signal }),
    enabled: options.enabled,
    staleTime: 30_000,
    retry: false,
    // No previous answer while a new key loads: it was another folder's, or another state of T3 Code's.
  });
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

/**
 * A machine to open and bring into view on the Fleet page, set by whatever sends the user there to do something
 * about it: the part that connects its T3 Code, or the whole card, which Settings itself scrolls to when it is opened
 * at `machineAnchor`. The page clears it once shown.
 */
export const useMachineFocus = create<{
  id: string | null;
  part: "t3" | "card";
  focus: (id: string | null, part?: "t3" | "card") => void;
}>((set) => ({
  id: null,
  part: "t3",
  focus: (id, part = "t3") => set({ id, part }),
}));

/** The settings target of a machine's card. */
export const machineAnchor = (id: string): string => `integrations.fleet.machine.${id}`;

// --- This board's own runner, for another board (docs/features/fleet.md#a-board-that-is-also-a-runner) ---

/** While the runner is on, the board pairing with it shows up without a reload: nothing publishes that here. */
const HOSTED_RUNNER_REFETCH_MS = 5_000;

export function useHostedRunner() {
  return useQuery({
    queryKey: queryKeys.hostedRunner,
    queryFn: ({ signal }) => api<HostedRunnerStatus>(HOSTED_RUNNER_PATH, { signal }),
    refetchInterval: (query) => (query.state.data?.enabled ? HOSTED_RUNNER_REFETCH_MS : false),
  });
}

export function useConfigureHostedRunner() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateHostedRunnerInput) =>
      api<HostedRunnerStatus>(HOSTED_RUNNER_PATH, { method: "PATCH", body: input }),
    onSuccess: (status) => queryClient.setQueryData(queryKeys.hostedRunner, status),
    // A refusal over runs in flight is a question the section asks itself, with Stop anyway.
    onError: (error, input) =>
      error instanceof ApiError && error.code === "CONFLICT" && !input.force
        ? undefined
        : failed("Couldn't change whether other machines run tasks here")(error),
  });
}

/** A one-time code for another board; it is shown here once and never kept. */
export function useHostedRunnerPairingCode() {
  return useMutation({
    mutationFn: () => api<HostedRunnerPairingCode>(HOSTED_RUNNER_PAIRING_PATH, { method: "POST" }),
    onError: failed("Couldn't make a pairing code"),
  });
}

export function useUnpairHostedRunner() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api<HostedRunnerStatus>(HOSTED_RUNNER_PAIRING_PATH, { method: "DELETE" }),
    onSuccess: (status) => queryClient.setQueryData(queryKeys.hostedRunner, status),
    onError: failed("Couldn't unpair the board"),
  });
}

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

/** The routes answer with the view, which goes straight into the cache. */
function useChecklistMutation<Input>(
  projectId: string,
  request: (input: Input) => Promise<ProjectChecklistView>,
  failure: string,
) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: request,
    onSuccess: (view) => client.setQueryData(projectChecklistKey(projectId), view),
    onError: failed(failure),
  });
}

export function useSaveProjectChecklist(projectId: string) {
  return useChecklistMutation(
    projectId,
    (input: SetProjectChecklistInput) =>
      api<ProjectChecklistView>(`/api/projects/${enc(projectId)}/checklist`, { method: "PUT", body: input }),
    "Couldn't save the checklist",
  );
}

export function useRegenerateProjectChecklist(projectId: string) {
  return useChecklistMutation(
    projectId,
    () => api<ProjectChecklistView>(`/api/projects/${enc(projectId)}/checklist/generate`, { method: "POST" }),
    "Couldn't read the repository",
  );
}

export function useRunProjectChecks(projectId: string) {
  return useChecklistMutation(
    projectId,
    () => api<ProjectChecklistView>(`/api/projects/${enc(projectId)}/checklist/run`, { method: "POST" }),
    "Couldn't run the checks",
  );
}

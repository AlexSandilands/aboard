import {
  BACKUPS_PATH,
  type BackedUpBoard,
  type BackupDiff,
  type BackupHistory,
  type Backups,
  type BackupSource,
  type BringBackInput,
  type BringBackResult,
  type OpenRepository,
  type RestoreBoardInput,
  type RestoreBoardResult,
  type RestoreTasksInput,
  type RestoreTasksResult,
} from "@repo/contracts";
import {
  infiniteQueryOptions,
  queryOptions,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { toastManager } from "~/components/ui/toast";
import { api } from "~/lib/api";
import { goToBoard, useBoards } from "./boards";
import { queryKeys } from "./queryKeys";

// Cortex's backup: how it is doing, and what can be brought back from it (docs/features/backup.md).

const post = <T>(path: string, body: unknown = {}) => api<T>(`${BACKUPS_PATH}/${path}`, { method: "POST", body });

/** How the backups are doing. Polled while shown, quickly while one is running. */
export const useBackups = (enabled = true) =>
  useQuery({
    enabled,
    queryKey: queryKeys.backups,
    queryFn: ({ signal }) => api<Backups>(BACKUPS_PATH, { signal }),
    refetchInterval: ({ state }) => (state.data?.status.running ? 1000 : 15_000),
  });

/** Backs up now: given why the backup is held, although it is. */
export function useRunBackup() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (evenIf: OpenRepository | null) => post<Backups>("run", { evenIf }),
    onSuccess: (backups) => {
      client.setQueryData(queryKeys.backups, backups);
      forgetRepository(client);
    },
  });
}

/** Another backup, or another repository: what was read of it is out of date. */
export const forgetRepository = (client: QueryClient): void =>
  client.removeQueries({ queryKey: queryKeys.backupRepository, type: "inactive" });

export function useDisconnectBackup() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => api<void>(`${BACKUPS_PATH}/repository`, { method: "DELETE" }),
    onSuccess: () => forgetRepository(client),
    // A toast, over the question that is still open: the page behind it can't be seen.
    onError: (error) =>
      void toastManager.add({ type: "error", title: "Couldn't disconnect GitHub", description: error.message }),
    onSettled: () => {
      void client.invalidateQueries({ queryKey: queryKeys.setup });
      return client.invalidateQueries({ queryKey: queryKeys.backups });
    },
  });
}

/** The boards in the repository. */
export const backedUpBoardsQuery = queryOptions({
  queryKey: [...queryKeys.backupRepository, "boards"],
  queryFn: ({ signal }) => api<BackedUpBoard[]>(`${BACKUPS_PATH}/boards`, { signal }),
  staleTime: 0,
});

const query = (source: BackupSource) => new URLSearchParams({ ...source }).toString();

/** The backups of the board in a folder, newest first, a page at a time. */
export const backupHistoryQuery = (folder: string) =>
  infiniteQueryOptions({
    queryKey: [...queryKeys.backupRepository, "history", folder],
    queryFn: ({ pageParam, signal }) => {
      const page = new URLSearchParams({ folder, ...(pageParam ? { before: pageParam } : {}) });
      return api<BackupHistory>(`${BACKUPS_PATH}/history?${page.toString()}`, { signal });
    },
    initialPageParam: "",
    getNextPageParam: ({ commits, more }) => (more ? commits.at(-1)?.commit : undefined),
    select: ({ pages }) => pages.flatMap(({ commits }) => commits),
    enabled: folder !== "",
    // Every hour has a new backup, which nothing tells the page of. Kept, an old list would offer its first as the latest.
    staleTime: 0,
    gcTime: 0,
  });
export const useBackupHistory = (folder: string) => useInfiniteQuery(backupHistoryQuery(folder));

/** How a backup differs from its board now; only for one that is on Cortex. */
export const backupDiffQuery = (folder: string, commit: string, enabled: boolean) =>
  queryOptions({
    queryKey: [...queryKeys.backupRepository, "diff", folder, commit],
    queryFn: ({ signal }) => api<BackupDiff>(`${BACKUPS_PATH}/diff?${query({ folder, commit })}`, { signal }),
    enabled: enabled && folder !== "" && commit !== "",
    staleTime: 0,
  });
export const useBackupDiff = (folder: string, commit: string, enabled: boolean) =>
  useQuery(backupDiffQuery(folder, commit, enabled));

export function useRestoreTasks() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: RestoreTasksInput) => post<RestoreTasksResult>("restore-tasks", input),
    onSettled: () => client.invalidateQueries({ queryKey: [...queryKeys.backupRepository, "diff"] }),
  });
}

/**
 * Boards that came, by way of the untouched starter board's place: this page may be that board's, and then goes on at the
 * first of them.
 */
async function boardsCame(client: QueryClient, openOn: string | undefined, came: string): Promise<void> {
  // The page says how many boards the next backup adds.
  void client.invalidateQueries({ queryKey: queryKeys.backups });
  await client.invalidateQueries({ queryKey: queryKeys.boards });
  const list = client.getQueryData<{ boards: Array<{ id: string; path: string }> }>(queryKeys.boards);
  const first = list?.boards.find(({ id }) => id === came);
  if (first && !list!.boards.some(({ id }) => id === openOn)) goToBoard(first, { samePage: true });
}

export function useRestoreBoard() {
  const client = useQueryClient();
  const current = useBoards().data?.current;
  return useMutation({
    mutationFn: (input: RestoreBoardInput) => post<RestoreBoardResult>("restore-board", input),
    onSuccess: ({ added, board }) => (added ? boardsCame(client, current, board.id) : undefined),
    onSettled: () => forgetRepository(client),
  });
}

export function useBringBack() {
  const client = useQueryClient();
  const current = useBoards().data?.current;
  return useMutation({
    mutationFn: (input: BringBackInput) => post<BringBackResult>("bring-back", input),
    onSuccess: ({ boards }) => boardsCame(client, current, boards[0]!.id),
    onSettled: () => forgetRepository(client),
  });
}

import {
  isMigrationOver,
  LOCAL_MIGRATION_PATH,
  type MigrationPreview,
  type MigrationView,
  type StartedMigration,
  type StartMigrationInput,
} from "@repo/contracts";
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { api } from "~/lib/api";
import { queryKeys } from "./queries";

// Migrating every board of this computer's server into Cortex (docs/features/board-moves.md#migrating-into-cortex). As
// with a move, the server drives it and the page asks where it stands until it is over.

const UNDER_WAY_EVERY_MS = 1_500;

export function useMigrationPreview(enabled = true) {
  return useQuery({
    queryKey: queryKeys.migrationPreview,
    queryFn: ({ signal }) => api<MigrationPreview>(`${LOCAL_MIGRATION_PATH}/preview`, { signal }),
    enabled,
    // What stands in the way changes as agents start and stop: read it again each time the dialog opens.
    refetchOnMount: "always",
  });
}

export function useCurrentMigration(enabled = true) {
  return useQuery({
    queryKey: queryKeys.currentMigration,
    queryFn: async ({ signal }) =>
      (await api<{ migration: MigrationView | null }>(`${LOCAL_MIGRATION_PATH}/current`, { signal })).migration,
    enabled,
    refetchInterval: ({ state }) => (state.data && !isMigrationOver(state.data.stage) ? UNDER_WAY_EVERY_MS : false),
  });
}

/** The migration as the server answered, and the boards again: each that moves is archived here. */
const settle = (client: QueryClient) => (migration: MigrationView | undefined) => {
  if (migration) client.setQueryData(queryKeys.currentMigration, migration);
  void client.invalidateQueries({ queryKey: queryKeys.currentMigration });
  void client.invalidateQueries({ queryKey: queryKeys.boards });
};

export function useStartMigration() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: StartMigrationInput) => api<StartedMigration>(LOCAL_MIGRATION_PATH, { body: input }),
    onSuccess: (started) => settle(client)(started.migration),
  });
}

const action = (name: "retry" | "cancel" | "machines" | "remove-old") => () =>
  api<MigrationView>(`${LOCAL_MIGRATION_PATH}/${name}`, { method: "POST" });

export function useRetryMigration() {
  const client = useQueryClient();
  return useMutation({ mutationFn: action("retry"), onSuccess: settle(client) });
}

export function useCancelMigration() {
  const client = useQueryClient();
  return useMutation({ mutationFn: action("cancel"), onSettled: settle(client) });
}

export function useMachinesAgain() {
  const client = useQueryClient();
  return useMutation({ mutationFn: action("machines"), onSuccess: settle(client) });
}

export function useRemoveOldBoards() {
  const client = useQueryClient();
  return useMutation({ mutationFn: action("remove-old"), onSuccess: settle(client) });
}

export function useDismissMigration() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => api<void>(`${LOCAL_MIGRATION_PATH}/dismiss`, { method: "POST" }),
    onSuccess: () => {
      client.setQueryData(queryKeys.currentMigration, null);
      void client.invalidateQueries({ queryKey: queryKeys.currentMigration });
    },
  });
}

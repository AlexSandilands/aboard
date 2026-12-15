import {
  isMoveOver,
  LOCAL_MOVES_PATH,
  type MoveDirection,
  type MovePreview,
  type MoveView,
  type StartedMove,
  type StartMoveInput,
} from "@repo/contracts";
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { api } from "~/lib/api";
import { queryKeys } from "./queries";

// Moving a board between this computer and Cortex (docs/features/board-moves.md). The computer drives the move; the
// page asks where it stands every second or so until it is over.

const UNDER_WAY_EVERY_MS = 1_500;

export function useMovePreview(direction: MoveDirection, enabled = true) {
  return useQuery({
    queryKey: queryKeys.movePreview(direction),
    queryFn: ({ signal }) => api<MovePreview>(`${LOCAL_MOVES_PATH}/preview?direction=${direction}`, { signal }),
    enabled,
    // What stands in the way changes as agents start and stop: read it again each time the dialog opens.
    refetchOnMount: "always",
  });
}

export function useCurrentMove() {
  return useQuery({
    queryKey: queryKeys.currentMove,
    queryFn: async ({ signal }) =>
      (await api<{ move: MoveView | null }>(`${LOCAL_MOVES_PATH}/current`, { signal })).move,
    refetchInterval: ({ state }) => (state.data && !isMoveOver(state.data.stage) ? UNDER_WAY_EVERY_MS : false),
  });
}

/** The move as the server answered, and the boards again: the one that leaves is archived, a new one may be made. */
const settle = (client: QueryClient) => (move: MoveView | undefined) => {
  if (move) client.setQueryData(queryKeys.currentMove, move);
  void client.invalidateQueries({ queryKey: queryKeys.currentMove });
  void client.invalidateQueries({ queryKey: queryKeys.boards });
};

export function useStartMove() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: StartMoveInput) => api<StartedMove>(LOCAL_MOVES_PATH, { body: input }),
    onSuccess: (started) => settle(client)(started.move),
  });
}

const movePath = (id: string, action: string) => `${LOCAL_MOVES_PATH}/${encodeURIComponent(id)}/${action}`;

export function useRetryMove() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<MoveView>(movePath(id, "retry"), { method: "POST" }),
    onSuccess: settle(client),
  });
}

export function useCancelMove() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<MoveView>(movePath(id, "cancel"), { method: "POST" }),
    onSettled: settle(client),
  });
}

export function useDismissMove() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<void>(movePath(id, "dismiss"), { method: "POST" }),
    onSuccess: () => {
      client.setQueryData(queryKeys.currentMove, null);
      void client.invalidateQueries({ queryKey: queryKeys.currentMove });
    },
  });
}

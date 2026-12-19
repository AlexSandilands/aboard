import {
  isServerMoveOver,
  LOCAL_SERVER_MOVES_PATH,
  type CurrentServerMove,
  type ServerMovePreview,
  type ServerMoveView,
  type StartedServerMove,
  type StartServerMoveInput,
} from "@repo/contracts";
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { api } from "~/lib/api";
import { queryKeys } from "./queries";

// Moving the whole server to another host (docs/features/server-moves.md). The Cortex that leaves drives the move; the
// page asks where it stands every second or so while it is under way.

const UNDER_WAY_EVERY_MS = 1_500;
/** Verifying waits on the owner and on runners connecting there, which takes longer than a step. */
const VERIFYING_EVERY_MS = 4_000;

export function useServerMovePreview(enabled = true) {
  return useQuery({
    queryKey: queryKeys.serverMovePreview,
    queryFn: ({ signal }) => api<ServerMovePreview>(`${LOCAL_SERVER_MOVES_PATH}/preview`, { signal }),
    enabled,
    // What stands in the way changes as agents start and stop, and machines connect: read it again on each opening.
    refetchOnMount: "always",
  });
}

export function useCurrentServerMove(enabled = true) {
  return useQuery({
    queryKey: queryKeys.currentServerMove,
    queryFn: ({ signal }) => api<CurrentServerMove>(`${LOCAL_SERVER_MOVES_PATH}/current`, { signal }),
    enabled,
    // A move started from another tab or computer isn't announced: read it again whenever the page shows it, as a
    // second start cancels one that waits for the owner.
    refetchOnMount: "always",
    refetchInterval: ({ state }) => {
      const move = state.data?.move;
      if (!move || isServerMoveOver(move.stage)) return false;
      return move.stage === "verifying" ? VERIFYING_EVERY_MS : UNDER_WAY_EVERY_MS;
    },
  });
}

/** The move as the server answered, and the boards again: they are archived while it moves, and on again after. */
const settle = (client: QueryClient) => (move: ServerMoveView | undefined) => {
  if (move) {
    client.setQueryData<CurrentServerMove>(queryKeys.currentServerMove, (current) =>
      current ? { ...current, move } : { move, arrived: null, movedTo: null },
    );
  }
  void client.invalidateQueries({ queryKey: queryKeys.currentServerMove });
  void client.invalidateQueries({ queryKey: queryKeys.boards });
};

export function useStartServerMove() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: StartServerMoveInput) => api<StartedServerMove>(LOCAL_SERVER_MOVES_PATH, { body: input }),
    onSuccess: (started) => settle(client)(started.move),
  });
}

const movePath = (id: string, action: string) => `${LOCAL_SERVER_MOVES_PATH}/${encodeURIComponent(id)}/${action}`;

/** One of the owner's buttons on a move under way: Try again now, Cancel, Finish, Roll back. */
export function useServerMoveAction(action: "retry" | "cancel" | "finish" | "rollback") {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<ServerMoveView>(movePath(id, action), { method: "POST" }),
    onSettled: settle(client),
  });
}

export function useDismissServerMove() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<void>(movePath(id, "dismiss"), { method: "POST" }),
    onSuccess: () => {
      client.setQueryData<CurrentServerMove>(queryKeys.currentServerMove, (current) =>
        current ? { ...current, move: null } : current,
      );
      void client.invalidateQueries({ queryKey: queryKeys.currentServerMove });
    },
  });
}

/** The new host's: delete the copy the server left on the machine it came from, once its week is over. */
export function useDeleteOldServer() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (moveId: string) => api<void>(movePath(moveId, "old"), { method: "DELETE" }),
    onSuccess: () => void client.invalidateQueries({ queryKey: queryKeys.currentServerMove }),
  });
}

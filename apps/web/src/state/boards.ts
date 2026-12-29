import {
  BOARDS_PATH,
  BRAND,
  type BoardList,
  type CreateBoardInput,
  type ListedBoard,
  type UpdateBoardInput,
} from "@repo/contracts";
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { isClosed, pageBoard, pageTitle } from "~/components/boards/boards.logic";
import { api } from "~/lib/api";
import { boardBase, boardCame, idStaysInAddress, pagePath, pinBoard, tellBoardsApart } from "~/lib/boardAddress";
import { useConnection } from "./connection";
import { queryKeys } from "./queries";

/*
 * The server's boards (docs/features/boards.md). Every open board hears of a change by `boards.changed`; a page whose
 * board can't be read hears nothing, and asks.
 */

const CLOSED_EVERY_MS = 5_000;

export function useBoards() {
  return useQuery({
    queryKey: queryKeys.boards,
    queryFn: async ({ signal }) => {
      const list = await api<BoardList>(BOARDS_PATH, { signal });
      // An address without a board can open another one by now, and everything here is about the page's own: the
      // board the server had for it when it was opened, which its requests name from then.
      return { ...list, current: pinBoard(list) };
    },
    refetchInterval: ({ state }) =>
      state.data && isClosed(pageBoard(state.data, state.data.current, boardBase)) ? CLOSED_EVERY_MS : false,
  });
}

/** Whether the server has several boards at work, so what they share is said to count for all of them. */
export const useSeveralBoards = (): boolean =>
  (useBoards().data?.boards.filter((b) => b.archivedAt === null).length ?? 0) > 1;

/** Loads a board's own pages, on the page that is open if `samePage`. */
export function goToBoard(board: Pick<ListedBoard, "path">, { samePage = false } = {}): void {
  const { search, hash } = window.location;
  // The address the page is leaving is no longer its board's, so Back mustn't go there.
  if (samePage) return window.location.replace(`${board.path}${pagePath().slice(1)}${search}${hash}`);
  window.location.assign(board.path);
}

/** Keeps the page on the board it was opened on, and says which that is; mounted once, above every page. */
export function useThisBoard(): void {
  const list = useBoards().data;
  useEffect(() => {
    if (!list) return;
    tellBoardsApart(list);
    if (boardCame(list)) return window.location.reload();
    const { board, moveTo } = pageBoard(list, list.current, boardBase, { idStays: idStaysInAddress });
    if (moveTo) return goToBoard({ path: moveTo }, { samePage: true });
    useConnection.getState().setArchived(board?.state === "archived");
    document.title = pageTitle(BRAND.name, list, list.current);
  }, [list]);
}

const boardPath = (id: string, action = "") => `${BOARDS_PATH}/${encodeURIComponent(id)}${action}`;

const readAgain = (client: QueryClient) => () => client.invalidateQueries({ queryKey: queryKeys.boards });

/** The refusals of these are shown where they were asked for. */
export function useCreateBoard() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateBoardInput) => api<ListedBoard>(BOARDS_PATH, { body: input }),
    onSuccess: readAgain(client),
  });
}

export function useArchiveBoard() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<ListedBoard>(boardPath(id, "/archive"), { method: "POST" }),
    onSuccess: readAgain(client),
  });
}

/** Also tries one again that couldn't be opened. */
export function useRestoreBoard() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<ListedBoard>(boardPath(id, "/restore"), { method: "POST" }),
    onSettled: readAgain(client),
  });
}

export function useDeleteBoard() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ id, name }: { id: string; name: string }) =>
      api<void>(boardPath(id), { method: "DELETE", body: { name } }),
    onSuccess: readAgain(client),
  });
}

export function useUpdateBoard() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...input }: UpdateBoardInput & { id: string }) =>
      api<ListedBoard>(boardPath(id), { method: "PATCH", body: input }),
    onSettled: readAgain(client),
  });
}

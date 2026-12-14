import { BOARDS_PATH, type BoardList } from "@repo/contracts";
import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { api } from "~/lib/api";
import { tellBoardsApart } from "~/lib/boardAddress";
import { queryKeys } from "./queries";

/*
 * The server's boards (docs/features/boards.md). Every open board hears of a change by `boards.changed`.
 */

export function useBoards() {
  return useQuery({
    queryKey: queryKeys.boards,
    queryFn: ({ signal }) => api<BoardList>(BOARDS_PATH, { signal }),
  });
}

/** Keeps the name this board has in copied prompts; mounted once, by the app's frame. */
export function useBoardsToldApart(): void {
  const list = useBoards().data;
  useEffect(() => {
    if (list) tellBoardsApart(list);
  }, [list]);
}

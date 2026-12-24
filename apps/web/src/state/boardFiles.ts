import {
  BOARD_FILES_PATH,
  OLD_BOARDS_PATH,
  OLD_BOARDS_SETTINGS_PATH,
  type BoardFilesView,
  type BoardUpload,
  type BroughtBoards,
  type DismissOldBoardsInput,
  type OldBoardsView,
  type RemoveOldFolderInput,
} from "@repo/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toastManager } from "~/components/ui/toast";
import { bringBody, partRange, uploadParts } from "~/components/settings/boards/boardFiles.logic";
import { api, ApiError, apiBytes } from "~/lib/api";
import { toBoard } from "~/lib/boardAddress";
import { queryKeys } from "./queries";

// Bringing boards into Cortex (docs/features/board-moves.md#migrating-into-cortex): the old board server's folder on
// Cortex's computer, and board files exported and imported.

export function useOldBoards(enabled = true) {
  return useQuery({
    queryKey: queryKeys.oldBoards,
    queryFn: ({ signal }) => api<OldBoardsView>(OLD_BOARDS_PATH, { signal }),
    enabled,
    // What stands in the way (the old server running) changes outside this page.
    refetchOnMount: "always",
  });
}

/**
 * `replaceStarter`: the desktop's first run asked for this bring, which takes the place of the starter board while it is
 * untouched. The page may be that board's, gone once the bring is done: it opens the same line again at the address of no
 * board, which is the first board brought, where what is left shows.
 */
export function useBringOldBoards({ replaceStarter = false } = {}) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () =>
      api<BroughtBoards>(`${OLD_BOARDS_PATH}/bring`, {
        method: "POST",
        body: bringBody(replaceStarter),
      }),
    onSuccess: () => {
      if (replaceStarter) location.assign(`${location.origin}/${OLD_BOARDS_SETTINGS_PATH}`);
    },
    // Held until the folder is read again, so its window goes straight on to what is left.
    onSettled: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: queryKeys.oldBoards }),
        client.invalidateQueries({ queryKey: queryKeys.boards }),
      ]),
  });
}

export function useRemoveOldFolder() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: RemoveOldFolderInput) => api<void>(`${OLD_BOARDS_PATH}/remove`, { body: input }),
    // The section goes with the folder when nothing is left to do by hand, so this says it worked.
    onSuccess: () =>
      toastManager.add({
        type: "success",
        title: "Old folder removed",
        description: "The boards brought from it stay as they are.",
      }),
    // Refused for something the dialog didn't show: it shows it now.
    onSettled: () => void client.invalidateQueries({ queryKey: queryKeys.oldBoards }),
  });
}

/** Ends the report of what was brought, once the old folder is gone. */
export function useDismissOldBoards() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: DismissOldBoardsInput) => api<void>(`${OLD_BOARDS_PATH}/dismiss`, { body: input }),
    // Refused for a line the page didn't show: it shows it now. Held until it is read again, so the button
    // stays off until the section goes.
    onSettled: () => client.invalidateQueries({ queryKey: queryKeys.oldBoards }),
  });
}

/** What adding boards would do to Sail, asked as their window opens. */
export function useBringingSail(enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.boardFiles,
    queryFn: ({ signal }) => api<BoardFilesView>(BOARD_FILES_PATH, { signal }),
    enabled,
    // Any board's switches change it, which this page doesn't hear of.
    staleTime: 0,
  }).data?.sail;
}

/** Where a board file of one board, or of every board, downloads from. */
export const exportHref = (boardId: string | null): string =>
  toBoard(`${BOARD_FILES_PATH}/export${boardId ? `?board=${encodeURIComponent(boardId)}` : ""}`);

/** Uploads a board file in parts, saying how far it has got, then builds its boards. */
export function useImportBoardFile() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async ({
      file,
      onProgress,
      signal,
    }: {
      file: File;
      onProgress: (fraction: number) => void;
      signal: AbortSignal;
    }) => {
      onProgress(0);
      const upload = await api<BoardUpload>(BOARD_FILES_PATH, {
        body: { bytes: file.size, name: file.name },
        signal,
      });
      await uploadParts({
        missing: upload.missing,
        send: (index) => {
          const { start, end } = partRange(index, file.size);
          const path = `${BOARD_FILES_PATH}/${upload.id}/parts/${index}`;
          return apiBytes<BoardUpload>(path, file.slice(start, end), { signal });
        },
        refused: (error) => error instanceof ApiError && error.status >= 400 && error.status < 500,
        onProgress,
        signal,
      });
      // From here it can't be cancelled: the server builds the boards whether or not the page still listens.
      return api<BroughtBoards>(`${BOARD_FILES_PATH}/${upload.id}/import`, { method: "POST" });
    },
    onSettled: () => void client.invalidateQueries({ queryKey: queryKeys.boards }),
  });
}

import {
  BOARD_FILES_PATH,
  OLD_BOARDS_PATH,
  OLD_BOARDS_SETTINGS_PATH,
  type BoardUpload,
  type BroughtBoards,
  type OldBoardsView,
  type RemoveOldFolderInput,
} from "@repo/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { partRange } from "~/components/settings/boards/boardFiles.logic";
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
 * untouched. The page may be that board's, gone once the bring is done: it opens the same row again at the address of no
 * board, which is the first board brought, where the bring's result shows.
 */
export function useBringOldBoards({ replaceStarter = false } = {}) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () =>
      api<BroughtBoards>(`${OLD_BOARDS_PATH}/bring`, {
        method: "POST",
        body: replaceStarter ? { replaceStarter } : {},
      }),
    onSuccess: () => {
      if (replaceStarter) location.assign(`${location.origin}/${OLD_BOARDS_SETTINGS_PATH}`);
    },
    onSettled: () => {
      void client.invalidateQueries({ queryKey: queryKeys.oldBoards });
      void client.invalidateQueries({ queryKey: queryKeys.boards });
    },
  });
}

export function useRemoveOldFolder() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: RemoveOldFolderInput) => api<void>(`${OLD_BOARDS_PATH}/remove`, { body: input }),
    // Refused for something the dialog didn't show: it shows it now.
    onSettled: () => void client.invalidateQueries({ queryKey: queryKeys.oldBoards }),
  });
}

/** Where a board file of one board, or of every board, downloads from. */
export const exportHref = (boardId: string | null): string =>
  toBoard(`${BOARD_FILES_PATH}/export${boardId ? `?board=${encodeURIComponent(boardId)}` : ""}`);

/** A part that fails on the way (not refused) is sent again this many times before the upload gives up. */
const PART_TRIES = 3;

async function sendPart(id: string, index: number, file: File, signal: AbortSignal): Promise<BoardUpload> {
  const { start, end } = partRange(index, file.size);
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await apiBytes<BoardUpload>(`${BOARD_FILES_PATH}/${id}/parts/${index}`, file.slice(start, end), {
        signal,
      });
    } catch (error) {
      const refused = error instanceof ApiError && error.status >= 400 && error.status < 500;
      if (refused || signal.aborted || attempt >= PART_TRIES) throw error;
    }
  }
}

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
      let sent = 0;
      for (const index of upload.missing) {
        await sendPart(upload.id, index, file, signal);
        sent += 1;
        onProgress(sent / upload.missing.length);
      }
      return api<BroughtBoards>(`${BOARD_FILES_PATH}/${upload.id}/import`, { method: "POST", signal });
    },
    onSettled: () => void client.invalidateQueries({ queryKey: queryKeys.boards }),
  });
}

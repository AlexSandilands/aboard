import {
  BOARD_FILES_PATH,
  OLD_BOARDS_PATH,
  OLD_BOARDS_SETTINGS_PATH,
  partRange,
  uploadParts,
  type BoardFilesView,
  type BoardUpload,
  type BringingSail,
  type BroughtBoards,
  type DismissOldBoardsInput,
  type OldBoardsView,
  type RemoveOldFolderInput,
} from "@repo/contracts";
import {
  mutationOptions,
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
  type FetchStatus,
  type QueryClient,
} from "@tanstack/react-query";
import { toastManager } from "~/components/ui/toast";
import { bringBody } from "~/components/settings/boards/boardFiles.logic";
import { api, ApiError, apiBytes } from "~/lib/api";
import { toBoard } from "~/lib/boardAddress";
import { currentAnswer } from "~/lib/request.logic";
import { useAddedBoards } from "./addedBoards";
import { queryKeys } from "./queries";

// Bringing boards into Cortex (docs/features/board-moves.md#migrating-into-cortex): the old board server's folder on
// Cortex's computer, and board files exported and imported.

export const oldBoardsQuery = queryOptions({
  queryKey: queryKeys.oldBoards,
  queryFn: ({ signal }) => api<OldBoardsView>(OLD_BOARDS_PATH, { signal }),
  // The server may be this computer's, reached without a network: by default the read would wait for one.
  networkMode: "always",
  // What stands in the way (the old server running) changes outside this page.
  refetchOnMount: "always",
});

/**
 * Whether what was read is how things are now. A retry waits while the page isn't in front, which reads as neither
 * fetching nor failed and leaves the earlier answer: that isn't current either.
 */
export const readNow = ({
  data,
  error,
  fetchStatus,
}: {
  data: unknown;
  error: unknown;
  fetchStatus: FetchStatus;
}): boolean => currentAnswer({ data, error, isFetching: fetchStatus !== "idle" });

export const useOldBoards = (enabled = true) => useQuery({ ...oldBoardsQuery, enabled });

/**
 * `replaceStarter`: the desktop's first run asked for this bring, which takes the place of the starter board while it is
 * untouched. The page may be that board's, gone once the bring is done: it opens the same line again at the address of no
 * board, which is the first board brought, where what is left shows.
 */
export const useBringOldBoards = ({ replaceStarter = false } = {}) =>
  useMutation(bringOldBoards(useQueryClient(), replaceStarter));

export const bringOldBoards = (client: QueryClient, replaceStarter: boolean) =>
  mutationOptions({
    mutationFn: () =>
      api<BroughtBoards>(`${OLD_BOARDS_PATH}/bring`, {
        method: "POST",
        body: bringBody(replaceStarter),
      }),
    onSuccess: (brought) => {
      // They are here whether or not the folder can be read again, so its window never offers them twice.
      client.setQueryData(oldBoardsQuery.queryKey, (view) => (view?.found ? { ...view, brought } : view));
      if (replaceStarter) location.assign(`${location.origin}/${OLD_BOARDS_SETTINGS_PATH}`);
    },
    // The folder is read again for what removing it would lose, which the window waits for.
    onSettled: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: queryKeys.oldBoards }),
        client.invalidateQueries({ queryKey: queryKeys.boards }),
      ]),
  });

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

export const bringingSailQuery = queryOptions({
  queryKey: queryKeys.boardFiles,
  queryFn: ({ signal }) => api<BoardFilesView>(BOARD_FILES_PATH, { signal }),
  networkMode: "always",
  // Another board's own switches change it, which this page doesn't hear of: read as a window opens and as the owner
  // comes back to it. What every board shares comes by `sail.changed`.
  staleTime: 0,
  refetchOnWindowFocus: "always",
});

/** What the last read says of Sail; undefined while it is read again or when that failed, as Sail may have changed. */
export const sailNow = (read: {
  data: BoardFilesView | undefined;
  error: unknown;
  fetchStatus: FetchStatus;
}): BringingSail | undefined => (readNow(read) ? read.data?.sail : undefined);

/**
 * What adding boards would do to Sail, while their window is open. Not read again while it is `adding` them: that pauses
 * Sail itself, and the window says what it said before.
 */
export const useBringingSail = (adding: boolean) => sailNow(useQuery({ ...bringingSailQuery, enabled: !adding }));

/** Where a board file of one board, or of every board, downloads from. */
export const exportHref = (boardId: string | null): string =>
  toBoard(`${BOARD_FILES_PATH}/export${boardId ? `?board=${encodeURIComponent(boardId)}` : ""}`);

/** Uploads a board file in parts, saying how far it has got, then builds its boards. */
export const useImportBoardFile = () => useMutation(importBoardFile(useQueryClient()));

export const importBoardFile = (client: QueryClient) =>
  mutationOptions({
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
    // Here rather than in the window, which may be gone by the time the boards are built.
    onSuccess: (brought, { file }) => useAddedBoards.getState().keep(file.name, brought),
    onSettled: () => void client.invalidateQueries({ queryKey: queryKeys.boards }),
  });

import { goneBoards } from "@repo/contracts";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { BoardDot } from "~/components/boards/BoardDot";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Spinner } from "~/components/ui/spinner";
import { toastManager } from "~/components/ui/toast";
import { useNow } from "~/hooks/useNow";
import { backedUpBoardsQuery, useBringBack } from "~/state/backups";
import { useBringingSail } from "~/state/boardFiles";
import { SailWillPause } from "../boards/boardsComing";
import { foundWords, savedLine, starterMakesWay } from "./backups.logic";

/**
 * Offers the boards of the repository that aren't on Cortex: deleted ones, or another computer's. After `connecting` the
 * repository, or from Restore.
 */
export function FoundBoardsDialog({
  connecting,
  starter,
  onClose,
}: {
  connecting: boolean;
  /** Whether the only board here is the empty one Cortex started with. */
  starter: boolean;
  onClose: () => void;
}) {
  const boards = useQuery(backedUpBoardsQuery);
  const bring = useBringBack();
  const sail = useBringingSail(bring.isPending);
  /** Left where they are; the rest come. */
  const [left, setLeft] = useState<ReadonlySet<string>>(new Set());
  const found = boards.data ? goneBoards(boards.data) : [];
  const picked = found.filter(({ folder }) => !left.has(folder));
  // An archived board can't open in its place. As it was asked for while they come: that takes the starter board away.
  const replaceStarter = bring.isPending
    ? bring.variables.replaceStarter
    : starter && picked.some(({ archived }) => !archived);
  const now = useNow(60_000);
  const words = foundWords(found.length, connecting);
  const toggle = (folder: string) =>
    setLeft((was) => {
      const next = new Set(was);
      if (!next.delete(folder)) next.add(folder);
      return next;
    });
  const go = () =>
    bring.mutate(
      { folders: picked.map(({ folder }) => folder), replaceStarter },
      {
        onSuccess: ({ boards: came }) => {
          toastManager.add({
            type: "success",
            title: came.length === 1 ? `${came[0]!.name} is back` : `${came.length} boards are back`,
          });
          onClose();
        },
      },
    );
  return (
    // It stays open while it brings them: closed, it would lose the answer.
    <Dialog open onOpenChange={(open) => !open && !bring.isPending && onClose()}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>{boards.data ? words.title : "Boards in the repository"}</DialogTitle>
          {boards.data ? <DialogDescription>{words.description}</DialogDescription> : null}
        </DialogHeader>
        <DialogPanel className="flex flex-col gap-3 text-sm">
          {boards.data ? (
            <ul
              aria-label="Boards in the repository"
              className="m-0 max-h-80 list-none divide-y divide-border/50 overflow-y-auto rounded-lg border p-0"
            >
              {found.map((board) => (
                <li key={board.folder}>
                  <label className="flex cursor-pointer items-center gap-3 px-3 py-2.5">
                    <input
                      type="checkbox"
                      className="size-4 shrink-0 accent-primary"
                      checked={!left.has(board.folder)}
                      disabled={bring.isPending}
                      onChange={() => toggle(board.folder)}
                    />
                    <BoardDot color={board.color} className="size-3" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium">{board.name}</span>
                      <span className="block text-xs text-muted-foreground tabular-nums">{savedLine(board, now)}</span>
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          ) : boards.error ? null : (
            <Spinner />
          )}
          {replaceStarter ? (
            <Alert variant="warning">
              <AlertDescription>{starterMakesWay(picked.length)}</AlertDescription>
            </Alert>
          ) : null}
          {found.length > 0 && sail !== "paused" ? <SailWillPause /> : null}
          {(bring.error ?? boards.error) ? (
            <Alert variant="error">
              <AlertDescription className="break-words">{(bring.error ?? boards.error)!.message}</AlertDescription>
            </Alert>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <Button size="sm" variant="outline" disabled={bring.isPending} onClick={onClose}>
            Not now
          </Button>
          <Button size="sm" disabled={picked.length === 0 || bring.isPending} onClick={go}>
            {bring.isPending
              ? "Bringing back…"
              : picked.length > 1
                ? `Bring back ${picked.length} boards`
                : "Bring back 1 board"}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

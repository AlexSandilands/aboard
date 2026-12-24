import { typedBoardName, type BoardMove, type ListedBoard } from "@repo/contracts";
import { type ReactNode, useId, useState } from "react";
import { deleteText, movedRestoreWarning } from "~/components/boards/boards.logic";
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
import { Input } from "~/components/ui/input";
import { clearSettledError } from "~/lib/request.logic";
import { useArchiveBoard, useDeleteBoard, useRestoreBoard } from "~/state/boards";
import { useCloudBackups } from "~/state/queries";

/**
 * Asks before a board is changed. The request is the window's, so it stays open while that runs: closed, it would lose
 * its answer, and could be opened again to send a second one.
 */
function AskWindow({
  title,
  description,
  confirm,
  working,
  destructive = false,
  ready = true,
  busy,
  error,
  onConfirm,
  onClose,
  children,
}: {
  title: string;
  description: string;
  confirm: string;
  /** The button's label while the request runs. */
  working: string;
  destructive?: boolean;
  ready?: boolean;
  busy: boolean;
  /** The server's refusal, shown here where it was asked. */
  error: Error | null;
  onConfirm: () => void;
  onClose: () => void;
  children?: ReactNode;
}) {
  return (
    <Dialog open onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogPopup showCloseButton={false} className="max-w-md">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        {children || error ? (
          <DialogPanel className="flex flex-col gap-3 text-sm">
            {children}
            {error ? (
              <p role="alert" className="font-medium break-words text-destructive-foreground">
                {error.message}
              </p>
            ) : null}
          </DialogPanel>
        ) : null}
        <DialogFooter>
          <Button size="sm" variant="outline" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button
            size="sm"
            variant={destructive ? "destructive" : "default"}
            disabled={!ready || busy}
            onClick={onConfirm}
          >
            {busy ? working : confirm}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export function ArchiveBoardWindow({ board, onClose }: { board: ListedBoard; onClose: () => void }) {
  const archive = useArchiveBoard();
  return (
    <AskWindow
      title={`Archive ${board.name}?`}
      description="It becomes read-only and Sail stops on it. You can restore it at any time."
      confirm="Archive"
      working="Archiving…"
      busy={archive.isPending}
      error={archive.error}
      onConfirm={() => archive.mutate(board.id, { onSuccess: onClose })}
      onClose={onClose}
    />
  );
}

/** A board a move archived goes its own way once it is turned back on, so that is asked first. */
export function TurnBackOnWindow({
  board,
  moved,
  onClose,
}: {
  board: ListedBoard;
  moved: BoardMove;
  onClose: () => void;
}) {
  const restore = useRestoreBoard();
  return (
    <AskWindow
      title={`Turn ${board.name} back on?`}
      description={movedRestoreWarning(moved)}
      confirm="Turn it back on"
      working="Turning it on…"
      busy={restore.isPending}
      error={restore.error}
      onConfirm={() => restore.mutate(board.id, { onSuccess: onClose })}
      onClose={onClose}
    />
  );
}

/** Its name is typed first, as this can't be undone. */
export function DeleteBoardWindow({ board, onClose }: { board: ListedBoard; onClose: () => void }) {
  const remove = useDeleteBoard();
  const bucket = useCloudBackups().data?.bucket != null;
  const [typed, setTyped] = useState("");
  const fieldId = useId();
  const matches = typedBoardName(typed, board.name);
  const submit = () => {
    if (matches && !remove.isPending) remove.mutate({ id: board.id, name: typed }, { onSuccess: onClose });
  };
  return (
    <AskWindow
      title={`Delete ${board.name}?`}
      description={deleteText(board, { bucket })}
      confirm="Delete for good"
      working="Deleting…"
      destructive
      ready={matches}
      busy={remove.isPending}
      error={remove.error}
      onConfirm={submit}
      onClose={onClose}
    >
      <div className="flex flex-col gap-1">
        <label htmlFor={fieldId} className="text-xs">
          Type <span className="font-medium wrap-anywhere select-all">{board.name}</span> to delete it.
        </label>
        <Input
          id={fieldId}
          size="sm"
          autoFocus
          autoComplete="off"
          value={typed}
          // Locked while it deletes: an edit then would send a second delete.
          disabled={remove.isPending}
          onChange={(e) => {
            setTyped(e.target.value);
            clearSettledError(remove);
          }}
          onKeyDown={(e) => e.key === "Enter" && submit()}
        />
      </div>
    </AskWindow>
  );
}

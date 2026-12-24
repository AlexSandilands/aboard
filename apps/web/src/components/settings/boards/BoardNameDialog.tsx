import { BoardName, type BoardList, type ListedBoard } from "@repo/contracts";
import { useId, useState } from "react";
import { BoardDot } from "~/components/boards/BoardDot";
import { nameProblem, newBoardColor } from "~/components/boards/boards.logic";
import { HueSwatches } from "~/components/labels/HueSwatches";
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
import { goToBoard, useCreateBoard, useUpdateBoard } from "~/state/boards";

/** Makes a board and opens it. */
export function NewBoardDialog({ list, onClose }: { list: BoardList; onClose: () => void }) {
  const create = useCreateBoard();
  return (
    <BoardNameDialog
      title="New board"
      description="Automations that are on for every project run on its projects too. Its backup is off."
      confirm="Make and open"
      working="Making it…"
      boards={list.boards}
      start={{ name: "", color: newBoardColor(list) }}
      request={create}
      // The page is on its way to the new board once it is made.
      busy={create.isPending || create.isSuccess}
      onSubmit={(input) => create.mutate(input, { onSuccess: (board) => goToBoard(board) })}
      onClose={onClose}
    />
  );
}

/** A board's name and colour. */
export function EditBoardDialog({
  board,
  list,
  onClose,
}: {
  board: ListedBoard;
  list: BoardList;
  onClose: () => void;
}) {
  const update = useUpdateBoard();
  return (
    <BoardNameDialog
      title="Name and colour"
      confirm="Save"
      working="Saving…"
      boards={list.boards}
      except={board.id}
      start={board}
      request={update}
      busy={update.isPending}
      onSubmit={({ name, color }) => {
        // Only what changed: a name sent again counts as naming it, and another page may have changed the other.
        const change = { ...(name === board.name ? {} : { name }), ...(color === board.color ? {} : { color }) };
        if (Object.keys(change).length === 0) return onClose();
        update.mutate({ id: board.id, ...change }, { onSuccess: onClose });
      }}
      onClose={onClose}
    />
  );
}

function BoardNameDialog({
  title,
  description,
  confirm,
  working,
  boards,
  except,
  start,
  request,
  busy,
  onSubmit,
  onClose,
}: {
  title: string;
  description?: string;
  confirm: string;
  /** The button's label while the request runs. */
  working: string;
  boards: readonly ListedBoard[];
  /** The board being named, whose own name isn't taken. */
  except?: string;
  start: { name: string; color: number };
  request: { error: Error | null; isPending: boolean; isError: boolean; reset: () => void };
  busy: boolean;
  onSubmit: (input: { name: string; color: number }) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState(start.name);
  const [color, setColor] = useState(start.color);
  const nameId = useId();
  const taken = nameProblem(name, boards, except);
  const problem = taken ?? request.error?.message ?? null;
  const ready = BoardName.safeParse(name).success && !taken && !busy;
  const submit = () => {
    if (ready) onSubmit({ name: name.trim(), color });
  };
  return (
    <Dialog open onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogPopup className="max-w-sm">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {description ? <DialogDescription>{description}</DialogDescription> : null}
        </DialogHeader>
        <DialogPanel className="flex flex-col gap-4 text-sm">
          <div className="flex min-w-0 flex-col gap-1">
            <label htmlFor={nameId} className="text-xs font-medium text-foreground/80">
              Name
            </label>
            <div className="flex items-center gap-2">
              <BoardDot color={color} className="size-3" />
              <Input
                id={nameId}
                size="sm"
                autoFocus
                autoComplete="off"
                maxLength={60}
                value={name}
                aria-invalid={problem !== null}
                // Locked while it runs: an edit then would send it a second time.
                disabled={busy}
                onFocus={(e) => e.currentTarget.select()}
                onChange={(e) => {
                  setName(e.target.value);
                  clearSettledError(request);
                }}
                onKeyDown={(e) => e.key === "Enter" && submit()}
              />
            </div>
            {problem ? (
              <p role="alert" className="text-xs break-words text-destructive-foreground">
                {problem}
              </p>
            ) : null}
          </div>
          <div className="flex min-w-0 flex-col gap-1.5">
            <span className="text-xs font-medium text-foreground/80">Colour</span>
            <HueSwatches hue={color} onPick={setColor} disabled={busy} />
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button size="sm" variant="outline" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button size="sm" disabled={!ready} onClick={submit}>
            {busy ? working : confirm}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

import { BoardName, type BoardList } from "@repo/contracts";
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
import { goToBoard, useCreateBoard } from "~/state/boards";
import { Hint } from "../fleet/parts";

/** Makes a board and opens it. */
export function NewBoardDialog({ list, onClose }: { list: BoardList; onClose: () => void }) {
  const [name, setName] = useState("");
  const [color, setColor] = useState(() => newBoardColor(list));
  const create = useCreateBoard();
  const nameId = useId();
  const problem = nameProblem(name, list.boards) ?? create.error?.message ?? null;
  const from = list.boards.find(({ id }) => id === list.current)?.name;
  // The page is on its way to the new board once it is made.
  const busy = create.isPending || create.isSuccess;
  const ready = BoardName.safeParse(name).success && !nameProblem(name, list.boards) && !busy;
  const submit = () => {
    if (ready) create.mutate({ name: name.trim(), color }, { onSuccess: (board) => goToBoard(board) });
  };
  return (
    <Dialog open onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>New board</DialogTitle>
          <DialogDescription>Its own projects, tasks and settings.</DialogDescription>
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
                placeholder="Personal"
                aria-invalid={problem !== null}
                // Locked while it is made: an edit then would make a second board.
                disabled={busy}
                onChange={(e) => {
                  setName(e.target.value);
                  clearSettledError(create);
                }}
                onKeyDown={(e) => e.key === "Enter" && submit()}
              />
            </div>
            {problem ? (
              <p role="alert" className="text-xs text-destructive-foreground">
                {problem}
              </p>
            ) : null}
          </div>
          <div className="flex min-w-0 flex-col gap-1.5">
            <span className="text-xs font-medium text-foreground/80">Colour</span>
            <HueSwatches hue={color} onPick={setColor} disabled={busy} />
          </div>
          <Hint>Starts with {from ?? "this board"}&apos;s settings, with Sail and backup off.</Hint>
        </DialogPanel>
        <DialogFooter>
          <Button size="sm" variant="outline" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button size="sm" disabled={!ready} onClick={submit}>
            {busy ? "Making it…" : "Make and open"}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

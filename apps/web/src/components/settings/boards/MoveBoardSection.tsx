import {
  NOT_MOVED,
  typedBoardName,
  type BoardMoveRefusal,
  type MoveDirection,
  type MovePreview,
  type MoveView,
} from "@repo/contracts";
import { ArrowRightLeftIcon, ExternalLinkIcon, PlusIcon } from "lucide-react";
import { useId, useRef, useState } from "react";
import { useDesktopBoards } from "~/components/desktop/useDesktopBoards";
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
import { Spinner } from "~/components/ui/spinner";
import { Switch } from "~/components/ui/switch";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { openHref } from "~/lib/t3Links";
import { useBoards } from "~/state/boards";
import {
  useCancelMove,
  useCurrentMove,
  useDismissMove,
  useMovePreview,
  useRetryMove,
  useStartMove,
} from "~/state/moves";
import { useInCloud } from "~/state/queries";
import { Callout, Hint } from "../fleet/parts";
import { SettingsNote, SettingsRow, SettingsSection } from "../settingsLayout";
import {
  canStart,
  cortexAddress,
  moveActions,
  moveFraction,
  oldCopyLine,
  oldResult,
  previewCounts,
  stageLine,
} from "./moveBoard.logic";
import { NewBoardDialog } from "./NewBoardDialog";

// Settings › Integrations › Boards › Move board (docs/features/board-moves.md#the-move-screen). Beside the boards, as it
// is the server's: the board that leaves is archived while it moves, and its Cancel still has to work.

const Refusals = ({ refusals }: { refusals: BoardMoveRefusal[] }) =>
  refusals.map((refusal) => (
    <Callout key={refusal.kind} tone="error">
      <p className="font-medium">{refusal.message}</p>
      {refusal.items.length > 0 ? (
        <ul className="list-disc ps-5 text-xs">
          {refusal.items.map((item) => (
            <li key={item} className="break-words">
              {item}
            </li>
          ))}
        </ul>
      ) : null}
    </Callout>
  ));

const StaysBehind = () => (
  <details className="text-xs text-muted-foreground">
    <summary className="cursor-pointer select-none">What isn&apos;t moved</summary>
    <ul className="mt-1 list-disc ps-5">
      {NOT_MOVED.map((item) => (
        <li key={item}>{item}</li>
      ))}
    </ul>
  </details>
);

function PreviewFacts({ preview, direction }: { preview: MovePreview; direction: MoveDirection }) {
  if (direction === "from-cortex") {
    return (
      <Hint>
        You pick the board on Cortex. It becomes a new board here, beside {preview.board.name}, and the one on Cortex is
        turned off.
      </Hint>
    );
  }
  return (
    <div className="flex flex-col gap-2">
      <p>
        <span className="font-medium">{preview.board.name}</span>: {previewCounts(preview)}. It becomes a new board on
        Cortex, and this one is turned off before anything is copied.
      </p>
      {preview.missingImages > 0 ? (
        <Callout tone="warning">
          <p>
            {preview.missingImages === 1 ? "One image has" : `${preview.missingImages} images have`} no file here, so it
            can&apos;t be moved. Its task keeps the link, which won&apos;t open.
          </p>
        </Callout>
      ) : null}
      {preview.withoutRepository.length > 0 ? (
        <Hint>
          No repository: {preview.withoutRepository.map((p) => p.title).join(", ")}. On Cortex each is its folder on
          this computer&apos;s machine, when this computer already runs tasks for that Cortex. Otherwise agents there
          can only name it by id until you choose its machine and folder, or its repository, in the project&apos;s
          settings.
        </Hint>
      ) : null}
    </div>
  );
}

function MoveBoardDialog({ onClose, onStarted }: { onClose: () => void; onStarted: (allowUrl: string) => void }) {
  const [direction, setDirection] = useState<MoveDirection>("to-cortex");
  const preview = useMovePreview(direction);
  const [typedUrl, setTypedUrl] = useState<string | null>(null);
  const [deleteOld, setDeleteOld] = useState(false);
  const [typedName, setTypedName] = useState("");
  const start = useStartMove();
  const urlId = useId();
  const urlRef = useRef<HTMLInputElement>(null);
  const nameId = useId();
  const deleteId = useId();
  // The last move's address, else the Cortex the desktop app shows boards from.
  const known = useDesktopBoards()?.boards.cortexUrl ?? null;
  const typed = typedUrl ?? preview.data?.cortexUrl ?? known ?? "";
  const address = cortexAddress(typed);
  const name = preview.data?.board.name ?? "";
  // Moving from Cortex, the board is picked there, and its page asks again before deleting it.
  const confirmed = !deleteOld || direction === "from-cortex" || typedBoardName(typedName, name);
  const ready = canStart(preview.data, address, confirmed) && !start.isPending;
  const submit = () => {
    if (!ready || !("url" in address)) return;
    start.mutate(
      { cortexUrl: address.url, direction, deleteOld },
      {
        onSuccess: ({ allowUrl }) => {
          openHref(allowUrl);
          onStarted(allowUrl);
        },
      },
    );
  };
  return (
    <Dialog open onOpenChange={(next) => !next && !start.isPending && onClose()}>
      {/* The address is what is typed first; the way is picked by a click. */}
      <DialogPopup className="max-w-lg" initialFocus={urlRef}>
        <DialogHeader>
          <DialogTitle>Move a board</DialogTitle>
          <DialogDescription>
            Between this computer and your Cortex. The board is copied whole, then the copy it leaves is turned off, so
            it is never in use on both.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="flex flex-col gap-4 text-sm">
          <ToggleGroup
            aria-label="Which way"
            value={[direction]}
            onValueChange={(next) => {
              if (next[0] === "to-cortex" || next[0] === "from-cortex") setDirection(next[0]);
              start.reset();
            }}
          >
            <Toggle value="to-cortex">This board to Cortex</Toggle>
            <Toggle value="from-cortex">A board from Cortex</Toggle>
          </ToggleGroup>
          <div className="flex min-w-0 flex-col gap-1">
            <label htmlFor={urlId} className="text-xs font-medium text-foreground/80">
              Cortex address
            </label>
            <Input
              ref={urlRef}
              id={urlId}
              size="sm"
              autoComplete="url"
              inputMode="url"
              placeholder="https://cortex.example.com"
              value={typed}
              aria-invalid={typed !== "" && "problem" in address}
              onChange={(e) => {
                setTypedUrl(e.target.value);
                start.reset();
              }}
              onKeyDown={(e) => e.key === "Enter" && submit()}
            />
            {typed !== "" && "problem" in address ? (
              <p role="alert" className="text-xs text-destructive-foreground">
                {address.problem}
              </p>
            ) : null}
          </div>
          {preview.data ? (
            <>
              <PreviewFacts preview={preview.data} direction={direction} />
              <Refusals refusals={preview.data.refusals} />
            </>
          ) : preview.error ? (
            <p role="alert" className="text-destructive-foreground">
              Couldn&apos;t read the board. {preview.error.message}
            </p>
          ) : (
            <p className="flex items-center gap-2 text-muted-foreground">
              <Spinner className="size-3.5" /> Reading the board…
            </p>
          )}
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-3">
              <span id={deleteId} className="font-medium">
                Delete the old board
              </span>
              <Switch
                aria-labelledby={deleteId}
                checked={deleteOld}
                onCheckedChange={(on) => {
                  setDeleteOld(on);
                  setTypedName("");
                }}
              />
            </div>
            <Hint>{oldCopyLine(direction, deleteOld)}</Hint>
            {deleteOld && direction === "to-cortex" && name ? (
              <div className="flex flex-col gap-1">
                <label htmlFor={nameId} className="text-xs">
                  Type <span className="font-medium select-all">{name}</span> to delete it once it has moved.
                </label>
                <Input
                  id={nameId}
                  size="sm"
                  autoComplete="off"
                  value={typedName}
                  onChange={(e) => setTypedName(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && submit()}
                />
              </div>
            ) : null}
          </div>
          <StaysBehind />
          {start.error ? (
            <p role="alert" className="font-medium text-destructive-foreground">
              {start.error.message}
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <Button size="sm" variant="outline" disabled={start.isPending} onClick={onClose}>
            Cancel
          </Button>
          <Button size="sm" disabled={!ready} onClick={submit}>
            {start.isPending ? "Asking Cortex…" : "Continue on Cortex"}
            <ExternalLinkIcon />
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function MoveProgress({ move, allowUrl }: { move: MoveView; allowUrl: string | null }) {
  const retry = useRetryMove();
  const cancel = useCancelMove();
  const dismiss = useDismissMove();
  const can = moveActions(move);
  const fraction = moveFraction(move);
  const what = move.boardName ? `“${move.boardName}”` : "A board";
  const title =
    move.direction === "to-cortex" ? `${what} to ${move.cortexUrl}` : `${what} from ${move.cortexUrl} to here`;
  const error = retry.error ?? cancel.error ?? dismiss.error;
  const old = oldResult(move);
  const list = useBoards().data;
  const [making, setMaking] = useState(false);
  return (
    <SettingsRow
      id="integrations.boards.move-progress"
      title={<span className="break-all">{title}</span>}
      description={
        <span role="status" className="flex items-center gap-1.5">
          {can.cancel && move.stage !== "allowing" && move.stage !== "waiting" ? <Spinner className="size-3" /> : null}
          {stageLine(move)}
        </span>
      }
      control={
        <>
          {move.stage === "allowing" && allowUrl ? (
            <Button size="sm" variant="outline" onClick={() => openHref(allowUrl)}>
              Open Cortex <ExternalLinkIcon />
            </Button>
          ) : null}
          {can.retry ? (
            <Button size="sm" variant="outline" disabled={retry.isPending} onClick={() => retry.mutate(move.id)}>
              Try again now
            </Button>
          ) : null}
          {can.cancel ? (
            <Button size="sm" variant="outline" disabled={cancel.isPending} onClick={() => cancel.mutate(move.id)}>
              {cancel.isPending ? "Cancelling…" : "Cancel move"}
            </Button>
          ) : null}
          {can.dismiss ? (
            <Button size="sm" variant="ghost" disabled={dismiss.isPending} onClick={() => dismiss.mutate(move.id)}>
              Dismiss
            </Button>
          ) : null}
        </>
      }
    >
      <div className="mt-3 flex flex-col gap-2 text-sm">
        {fraction !== null && move.stage !== "done" ? (
          <div
            role="progressbar"
            aria-label="Copied"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(fraction * 100)}
            className="h-1.5 overflow-hidden rounded-full bg-muted"
          >
            <div
              className="h-full rounded-full bg-primary transition-[width]"
              style={{ width: `${fraction * 100}%` }}
            />
          </div>
        ) : null}
        {move.error && move.stage !== "done" ? (
          <Callout tone={move.stage === "waiting" ? "warning" : "error"}>
            <p className="break-words">{move.error}</p>
            {move.stage === "failed" ? (
              <p className="text-xs">
                {move.archivedHere
                  ? "The board here stays archived, as Cortex may have it. Look on Cortex: if the board isn't there, turn this one back on under Boards."
                  : "Nothing was moved: the board is where it was. Fix what it says and move it again."}
              </p>
            ) : null}
          </Callout>
        ) : null}
        <Refusals refusals={move.refusals} />
        {move.stage === "allowing" ? (
          <Hint>
            Say yes on Cortex, signed in as its owner, within ten minutes. Your browser comes back here to start the
            copy.
          </Hint>
        ) : null}
        {move.stage === "done" ? (
          <Callout tone="success">
            {move.newBoard ? (
              <p>
                <span className="font-medium">{move.newBoard.name}</span> is on{" "}
                {move.direction === "to-cortex" ? "Cortex" : "this computer"} now.{" "}
                <a className="font-medium underline" href={move.newBoard.url} target="_blank" rel="noreferrer">
                  Open it
                </a>
              </p>
            ) : null}
            {old ? <p>{old}</p> : null}
            {move.madeBoard ? (
              <p>
                This computer had no other board, so{" "}
                <a className="font-medium underline" href={move.madeBoard.path}>
                  {move.madeBoard.name}
                </a>{" "}
                was made.
              </p>
            ) : null}
            {move.direction === "to-cortex" && !move.madeBoard && list ? (
              <div>
                <Button size="xs" variant="outline" onClick={() => setMaking(true)}>
                  <PlusIcon /> New local board…
                </Button>
              </div>
            ) : null}
            <p className="text-xs">
              Connected machines aren&apos;t moved: add them to the new board again, and connect your agents to its
              address.
            </p>
          </Callout>
        ) : null}
        {error ? (
          <p role="alert" className="font-medium text-destructive-foreground">
            {error.message}
          </p>
        ) : null}
        {move.stage === "done" ? <StaysBehind /> : null}
      </div>
      {making && list ? <NewBoardDialog list={list} onClose={() => setMaking(false)} /> : null}
    </SettingsRow>
  );
}

/** Moves a board between this computer and Cortex, and follows the move once it has started. */
export function MoveBoardSection() {
  const inCloud = useInCloud();
  const boards = useBoards();
  const current = useCurrentMove();
  const [open, setOpen] = useState(false);
  // The address the owner allows the move at, kept to open again while it waits.
  const [allowUrl, setAllowUrl] = useState<string | null>(null);
  if (inCloud) {
    return (
      <SettingsSection id="integrations.boards.move" title="Move board">
        <SettingsNote>
          A board moves between a computer and this Cortex from the computer: open a board there, then Settings ›
          Integrations › Boards › Move board. You allow it here when it asks.
        </SettingsNote>
      </SettingsSection>
    );
  }
  if (!boards.data?.canManage) return null;
  const move = current.data ?? null;
  return (
    <SettingsSection id="integrations.boards.move" title="Move board">
      {move ? <MoveProgress move={move} allowUrl={allowUrl} /> : null}
      {move ? null : (
        <SettingsRow
          id="integrations.boards.move-board"
          title="Move a board to Cortex or from it"
          description="Copies a board whole to the other server and turns this copy off, so its agents carry on there."
          control={
            <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
              <ArrowRightLeftIcon /> Move…
            </Button>
          }
        />
      )}
      {open ? (
        <MoveBoardDialog
          onClose={() => setOpen(false)}
          onStarted={(url) => {
            setAllowUrl(url);
            setOpen(false);
          }}
        />
      ) : null}
    </SettingsSection>
  );
}

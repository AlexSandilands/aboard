import { typedBoardName, type BoardList, type BoardMove, type ListedBoard } from "@repo/contracts";
import { InfoIcon, PencilIcon, PlusIcon } from "lucide-react";
import { useId, useState } from "react";
import { BoardDot } from "~/components/boards/BoardDot";
import {
  boardActions,
  boardDates,
  boardFacts,
  boardGroups,
  boardPlace,
  deleteText,
  movedRestoreWarning,
  nameProblem,
  nextRowAction,
} from "~/components/boards/boards.logic";
import { HueSwatches } from "~/components/labels/HueSwatches";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { useNow } from "~/hooks/useNow";
import { clearSettledError } from "~/lib/request.logic";
import { cn } from "~/lib/utils";
import { useArchiveBoard, useBoards, useDeleteBoard, useRestoreBoard, useUpdateBoard } from "~/state/boards";
import { useCloudBackups } from "~/state/queries";
import { Callout, ToneBadge } from "../fleet/parts";
import { CopyButton, SettingsGroup, SettingsNote, SettingsSectionHeader } from "../shell/settingsLayout";
import { NewBoardDialog } from "./NewBoardDialog";

/** The name as a field, saved with Enter or on leaving it. Escape leaves it as it was. */
function RenameField({ board, boards, onDone }: { board: ListedBoard; boards: ListedBoard[]; onDone: () => void }) {
  const update = useUpdateBoard();
  const [name, setName] = useState(board.name);
  const problem = nameProblem(name, boards, board.id);
  const save = () => {
    const next = name.trim();
    if (next && next !== board.name && !problem) update.mutate({ id: board.id, name: next });
    onDone();
  };
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <Input
        size="sm"
        autoFocus
        autoComplete="off"
        className="max-w-72"
        aria-label={`New name for ${board.name}`}
        aria-invalid={problem !== null}
        maxLength={60}
        value={name}
        onFocus={(e) => e.currentTarget.select()}
        onChange={(e) => setName(e.target.value)}
        onBlur={save}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !problem) save();
          if (e.key === "Escape") {
            // Else it closes Settings too.
            e.stopPropagation();
            onDone();
          }
        }}
      />
      {problem ? (
        <p role="alert" className="text-xs text-destructive-foreground">
          {problem}
        </p>
      ) : null}
    </div>
  );
}

function ColorButton({ board }: { board: ListedBoard }) {
  const update = useUpdateBoard();
  return (
    <Popover>
      <PopoverTrigger
        aria-label={`Colour of ${board.name}`}
        title="Change colour"
        className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-full outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:size-10"
      >
        <BoardDot color={board.color} />
      </PopoverTrigger>
      <PopoverPopup align="start" width="sm" padding="compact">
        <HueSwatches hue={board.color} onPick={(color) => update.mutate({ id: board.id, color })} />
      </PopoverPopup>
    </Popover>
  );
}

type Archive = ReturnType<typeof useArchiveBoard>;
type Remove = ReturnType<typeof useDeleteBoard>;
type Restore = ReturnType<typeof useRestoreBoard>;

// The row owns each request, not its confirmation: closed while it runs, the confirmation would lose its answer and
// could be opened again to send a second one (`nextRowAction`).

function ArchiveCallout({ board, archive, onDone }: { board: ListedBoard; archive: Archive; onDone: () => void }) {
  return (
    <Callout tone="warning">
      <p>
        <strong className="font-semibold">Archive {board.name}?</strong> It becomes read-only until you restore it.
      </p>
      <Refusal error={archive.error} />
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={archive.isPending} onClick={() => archive.mutate(board.id, { onSuccess: onDone })}>
          Archive
        </Button>
        <Button size="sm" variant="ghost" disabled={archive.isPending} onClick={onDone}>
          Cancel
        </Button>
      </div>
    </Callout>
  );
}

function DeleteCallout({ board, remove, onDone }: { board: ListedBoard; remove: Remove; onDone: () => void }) {
  const bucket = useCloudBackups().data?.bucket != null;
  const [typed, setTyped] = useState("");
  const fieldId = useId();
  const matches = typedBoardName(typed, board.name);
  const submit = () => matches && !remove.isPending && remove.mutate({ id: board.id, name: typed });
  return (
    <Callout tone="error">
      <p>
        <strong className="font-semibold">Delete {board.name}?</strong> {deleteText(board, { bucket })}
      </p>
      <div className="flex flex-col gap-1">
        <label htmlFor={fieldId} className="text-xs">
          Type <span className="font-medium select-all">{board.name}</span> to delete it.
        </label>
        <Input
          id={fieldId}
          size="sm"
          autoFocus
          autoComplete="off"
          className="max-w-72"
          value={typed}
          // Locked while it deletes: an edit then would send a second delete.
          disabled={remove.isPending}
          onChange={(e) => {
            setTyped(e.target.value);
            clearSettledError(remove);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") submit();
            if (e.key === "Escape") {
              e.stopPropagation();
              onDone();
            }
          }}
        />
      </div>
      <Refusal error={remove.error} />
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="destructive" disabled={!matches || remove.isPending} onClick={submit}>
          Delete for good
        </Button>
        <Button size="sm" variant="ghost" disabled={remove.isPending} onClick={onDone}>
          Cancel
        </Button>
      </div>
    </Callout>
  );
}

/** A board a move archived goes its own way once it is turned back on, so that is asked first. */
function TurnBackOnCallout({
  board,
  moved,
  restore,
  onDone,
}: {
  board: ListedBoard;
  moved: BoardMove;
  restore: Restore;
  onDone: () => void;
}) {
  return (
    <Callout tone="warning">
      <p>
        <strong className="font-semibold">Turn {board.name} back on?</strong> {movedRestoreWarning(moved)}
      </p>
      <Refusal error={restore.error} />
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={restore.isPending} onClick={() => restore.mutate(board.id, { onSuccess: onDone })}>
          Turn it back on
        </Button>
        <Button size="sm" variant="ghost" disabled={restore.isPending} onClick={onDone}>
          Cancel
        </Button>
      </div>
    </Callout>
  );
}

const Refusal = ({ error }: { error: Error | null }) =>
  error ? (
    <p role="alert" className="font-medium text-destructive-foreground">
      {error.message}
    </p>
  ) : null;

/** What a row leaves out, one click deeper: why it couldn't be opened, its dates and where its file is. */
function BoardDetails({ board }: { board: ListedBoard }) {
  return (
    <Popover>
      <PopoverTrigger
        render={<Button size="icon-xs" variant="ghost" className="pointer-coarse:size-10" />}
        aria-label={`About ${board.name}`}
      >
        <InfoIcon />
      </PopoverTrigger>
      <PopoverPopup align="end" width="md" padding="compact">
        <div className="flex flex-col gap-1.5 text-xs">
          {board.error ? <p className="break-words text-destructive-foreground">{board.error}</p> : null}
          <p className="text-muted-foreground">{boardDates(board).join(" · ")}</p>
          <p className="text-muted-foreground">{boardPlace(window.location.host)}</p>
          <p className="flex min-w-0 items-center gap-1">
            <span className="min-w-0 font-mono break-all">{board.folder}</span>
            <CopyButton text={board.folder} label="Copy the folder's path" />
          </p>
        </div>
      </PopoverPopup>
    </Popover>
  );
}

function BoardRow({ board, list }: { board: ListedBoard; list: BoardList }) {
  const [doing, setDoing] = useState<"rename" | "archive" | "delete" | "turn-on" | null>(null);
  const restore = useRestoreBoard();
  const archive = useArchiveBoard();
  const remove = useDeleteBoard();
  const busy = restore.isPending || archive.isPending || remove.isPending;
  const can = boardActions(board, list);
  const done = () => setDoing(nextRowAction(doing, null, busy));
  const toggle = (what: "rename" | "archive" | "delete" | "turn-on") => setDoing(nextRowAction(doing, what, busy));
  const archived = board.state === "archived";
  return (
    <li className="flex flex-col gap-2 px-3 py-2.5 sm:px-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        {/* Grayed out, but not what can be done with it. */}
        <div className={cn("min-w-0 flex-1 basis-64", archived && "opacity-60 grayscale")}>
          {doing === "rename" ? (
            <RenameField board={board} boards={list.boards} onDone={done} />
          ) : (
            <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              <span className="flex min-w-0 items-center gap-1.5">
                {list.canManage ? (
                  <ColorButton board={board} />
                ) : (
                  <span className="flex size-5 shrink-0 items-center justify-center">
                    <BoardDot color={board.color} />
                  </span>
                )}
                <span className="min-w-0 truncate text-sm font-medium" title={board.name}>
                  {board.name}
                </span>
                {list.canManage ? (
                  <Button
                    size="icon-micro"
                    variant="ghost-muted"
                    className="pointer-coarse:size-10"
                    aria-label={`Rename ${board.name}`}
                    disabled={busy}
                    onClick={() => toggle("rename")}
                  >
                    <PencilIcon className="size-3" />
                  </Button>
                ) : null}
              </span>
              {board.id === list.current ? <ToneBadge tone="info">This board</ToneBadge> : null}
              {board.error ? <ToneBadge tone="error">Couldn&apos;t be opened</ToneBadge> : null}
            </span>
          )}
          <p className="ps-6.5 text-xs text-muted-foreground tabular-nums">{boardFacts(board).join(" · ")}</p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <BoardDetails board={board} />
          {can.open ? (
            <Button size="sm" variant="outline" render={<a href={board.path} aria-label={`Open ${board.name}`} />}>
              Open
            </Button>
          ) : null}
          {can.restore || can.retry ? (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              aria-expanded={board.moved && can.restore ? doing === "turn-on" : undefined}
              onClick={() => (board.moved && can.restore ? toggle("turn-on") : restore.mutate(board.id))}
            >
              {can.retry ? (restore.isPending ? "Trying…" : "Try again") : board.moved ? "Turn back on…" : "Restore"}
            </Button>
          ) : null}
          {can.archive ? (
            <Button
              size="sm"
              variant="outline"
              aria-label={`Archive ${board.name}`}
              aria-expanded={doing === "archive"}
              disabled={busy}
              onClick={() => toggle("archive")}
            >
              Archive…
            </Button>
          ) : null}
          {can.delete ? (
            <Button
              size="sm"
              variant="outline"
              aria-label={`Delete ${board.name}`}
              aria-expanded={doing === "delete"}
              disabled={busy}
              onClick={() => toggle("delete")}
            >
              Delete…
            </Button>
          ) : null}
        </div>
      </div>
      {restore.error ? (
        <Callout tone="error">
          <p className="break-words">{restore.error.message}</p>
        </Callout>
      ) : null}
      {doing === "turn-on" && can.restore && board.moved ? (
        <TurnBackOnCallout board={board} moved={board.moved} restore={restore} onDone={done} />
      ) : null}
      {doing === "archive" && can.archive ? <ArchiveCallout board={board} archive={archive} onDone={done} /> : null}
      {doing === "delete" && can.delete ? <DeleteCallout board={board} remove={remove} onDone={done} /> : null}
    </li>
  );
}

function BoardsCard({ list }: { list: BoardList }) {
  // So "5m ago" doesn't stand still.
  useNow(30_000);
  const { active, archived } = boardGroups(list);
  const rows = (boards: ListedBoard[]) => (
    <ul className="flex flex-col divide-y divide-border/50">
      {boards.map((board) => (
        <BoardRow key={board.id} board={board} list={list} />
      ))}
    </ul>
  );
  return (
    <>
      <SettingsGroup>{rows(active)}</SettingsGroup>
      {archived.length > 0 ? (
        <div className="space-y-2.5 pt-4">
          <SettingsSectionHeader title="Archived" />
          <SettingsGroup>{rows(archived)}</SettingsGroup>
        </div>
      ) : null}
    </>
  );
}

/** Settings › Server › Boards: the boards of this server (docs/features/boards.md#the-boards-page). */
export function BoardsSection() {
  const boards = useBoards();
  const [making, setMaking] = useState(false);
  return (
    <section id="server.boards.list" className="scroll-mt-4 space-y-2.5">
      <SettingsSectionHeader
        title="Boards"
        headerAction={
          boards.data?.canManage ? (
            <Button id="server.boards.new" size="xs" variant="outline" onClick={() => setMaking(true)}>
              <PlusIcon /> New board…
            </Button>
          ) : null
        }
      />
      {boards.data ? (
        <BoardsCard list={boards.data} />
      ) : (
        <SettingsGroup>
          {boards.error ? (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-3 sm:px-4">
              <p role="alert" className="min-w-0 flex-1 text-xs text-muted-foreground">
                Couldn&apos;t load the boards. {boards.error.message}
              </p>
              <Button size="sm" variant="outline" disabled={boards.isFetching} onClick={() => void boards.refetch()}>
                {boards.isFetching ? "Trying…" : "Try again"}
              </Button>
            </div>
          ) : (
            <SettingsNote>Loading boards...</SettingsNote>
          )}
        </SettingsGroup>
      )}
      {making && boards.data ? <NewBoardDialog list={boards.data} onClose={() => setMaking(false)} /> : null}
    </section>
  );
}

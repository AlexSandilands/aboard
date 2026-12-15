import { typedBoardName, type BoardList, type BoardMove, type ListedBoard } from "@repo/contracts";
import { PencilIcon, PlusIcon } from "lucide-react";
import { useId, useState } from "react";
import { BoardDot } from "~/components/boards/BoardDot";
import {
  boardActions,
  boardFacts,
  boardGroups,
  boardPlace,
  deleteText,
  movedRestoreWarning,
  nameProblem,
} from "~/components/boards/boards.logic";
import { HueSwatches } from "~/components/labels/HueSwatches";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { useNow } from "~/hooks/useNow";
import { cn } from "~/lib/utils";
import { useArchiveBoard, useBoards, useDeleteBoard, useRestoreBoard, useUpdateBoard } from "~/state/boards";
import { useCloudBackups, useInCloud } from "~/state/queries";
import { Callout, Part, ToneBadge } from "../fleet/parts";
import { CopyButton, SettingsGroup, SettingsNote, SettingsSectionHeader } from "../settingsLayout";
import { machinePlaces } from "~/components/boards/machineBoards.logic";
import { useFleet } from "~/state/fleet";
import { MachineBoardsSection } from "./MachineBoards";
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
        className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-full outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
      >
        <BoardDot color={board.color} />
      </PopoverTrigger>
      <PopoverPopup align="start" width="sm" padding="compact">
        <HueSwatches hue={board.color} onPick={(color) => update.mutate({ id: board.id, color })} />
      </PopoverPopup>
    </Popover>
  );
}

function ArchiveCallout({ board, onDone }: { board: ListedBoard; onDone: () => void }) {
  const archive = useArchiveBoard();
  return (
    <Callout tone="warning">
      <p>
        <strong className="font-semibold">Archive {board.name}?</strong> It stays here and you can still read it, but
        nothing runs on it and nothing can be changed. Its machines disconnect. You can restore it at any time.
      </p>
      <Refusal error={archive.error} />
      <div className="flex flex-wrap gap-2">
        <Button size="xs" disabled={archive.isPending} onClick={() => archive.mutate(board.id, { onSuccess: onDone })}>
          Archive
        </Button>
        <Button size="xs" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
      </div>
    </Callout>
  );
}

function DeleteCallout({ board, onDone }: { board: ListedBoard; onDone: () => void }) {
  const remove = useDeleteBoard();
  const inCloud = useInCloud();
  const bucket = useCloudBackups(inCloud).data?.bucket != null;
  const [typed, setTyped] = useState("");
  const fieldId = useId();
  const matches = typedBoardName(typed, board.name);
  const submit = () => matches && !remove.isPending && remove.mutate({ id: board.id, name: typed });
  return (
    <Callout tone="error">
      <p>
        <strong className="font-semibold">Delete {board.name}?</strong> {deleteText(board, { inCloud, bucket })}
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
          onChange={(e) => {
            setTyped(e.target.value);
            remove.reset();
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
        <Button size="xs" variant="destructive" disabled={!matches || remove.isPending} onClick={submit}>
          Delete for good
        </Button>
        <Button size="xs" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
      </div>
    </Callout>
  );
}

/** A board a move archived goes its own way once it is turned back on, so that is asked first. */
function TurnBackOnCallout({ board, moved, onDone }: { board: ListedBoard; moved: BoardMove; onDone: () => void }) {
  const restore = useRestoreBoard();
  return (
    <Callout tone="warning">
      <p>
        <strong className="font-semibold">Turn {board.name} back on?</strong> {movedRestoreWarning(moved)}
      </p>
      <Refusal error={restore.error} />
      <div className="flex flex-wrap gap-2">
        <Button size="xs" disabled={restore.isPending} onClick={() => restore.mutate(board.id, { onSuccess: onDone })}>
          Turn it back on
        </Button>
        <Button size="xs" variant="ghost" onClick={onDone}>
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

function BoardRow({ board, list }: { board: ListedBoard; list: BoardList }) {
  const [doing, setDoing] = useState<"rename" | "archive" | "delete" | "turn-on" | null>(null);
  const restore = useRestoreBoard();
  const inCloud = useInCloud();
  const can = boardActions(board, list);
  const done = () => setDoing(null);
  const toggle = (what: "archive" | "delete" | "turn-on") => setDoing(doing === what ? null : what);
  const archived = board.state === "archived";
  return (
    <li className="flex flex-col gap-2 py-1.5">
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
                <span className="min-w-0 text-sm font-medium break-words">{board.name}</span>
                {list.canManage ? (
                  <Button
                    size="icon-micro"
                    variant="ghost-muted"
                    aria-label={`Rename ${board.name}`}
                    onClick={() => setDoing("rename")}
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
          <p className="flex min-w-0 items-center gap-1 ps-6.5 text-xs text-muted-foreground">
            <span className="min-w-0">
              {boardPlace(inCloud ? window.location.host : null)}{" "}
              <span className="font-mono break-all">{board.folder}</span>
            </span>
            <CopyButton text={board.folder} label="Copy the folder's path" />
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {can.open ? (
            <Button size="xs" variant="ghost" render={<a href={board.path} aria-label={`Open ${board.name}`} />}>
              Open
            </Button>
          ) : null}
          {can.restore || can.retry ? (
            <Button
              size="xs"
              variant="outline"
              disabled={restore.isPending}
              aria-expanded={board.moved && can.restore ? doing === "turn-on" : undefined}
              onClick={() => (board.moved && can.restore ? toggle("turn-on") : restore.mutate(board.id))}
            >
              {can.retry ? (restore.isPending ? "Trying…" : "Try again") : board.moved ? "Turn back on…" : "Restore"}
            </Button>
          ) : null}
          {can.archive ? (
            <Button
              size="xs"
              variant="outline"
              aria-label={`Archive ${board.name}`}
              aria-expanded={doing === "archive"}
              onClick={() => toggle("archive")}
            >
              Archive…
            </Button>
          ) : null}
          {can.delete ? (
            <Button
              size="xs"
              variant="outline"
              aria-label={`Delete ${board.name}`}
              aria-expanded={doing === "delete"}
              onClick={() => toggle("delete")}
            >
              Delete…
            </Button>
          ) : null}
        </div>
      </div>
      {board.error || restore.error ? (
        <Callout tone="error">
          <p className="break-words">{restore.error?.message ?? board.error}</p>
        </Callout>
      ) : null}
      {doing === "turn-on" && can.restore && board.moved ? (
        <TurnBackOnCallout board={board} moved={board.moved} onDone={done} />
      ) : null}
      {doing === "archive" && can.archive ? <ArchiveCallout board={board} onDone={done} /> : null}
      {doing === "delete" && can.delete ? <DeleteCallout board={board} onDone={done} /> : null}
    </li>
  );
}

function BoardsCard({ list }: { list: BoardList }) {
  // So "5m ago" doesn't stand still.
  useNow(30_000);
  const { active, archived } = boardGroups(list);
  const rows = (boards: ListedBoard[]) => (
    <ul className="flex flex-col">
      {boards.map((board) => (
        <BoardRow key={board.id} board={board} list={list} />
      ))}
    </ul>
  );
  return (
    <SettingsGroup>
      <Part title={archived.length > 0 ? "Active" : "On this server"}>{rows(active)}</Part>
      {archived.length > 0 ? <Part title="Archived">{rows(archived)}</Part> : null}
      {list.boards.length === 1 ? (
        <SettingsNote>
          Make another board to keep things apart, such as one for personal projects beside this one. Each has its own
          projects, tasks, settings and Sail.
        </SettingsNote>
      ) : null}
    </SettingsGroup>
  );
}

/** Settings › Integrations › Boards: the boards of this server (docs/features/boards.md#the-boards-page). */
export function BoardsSection() {
  const boards = useBoards();
  const [making, setMaking] = useState(false);
  return (
    <section id="integrations.boards.list" className="scroll-mt-4 space-y-2.5">
      <SettingsSectionHeader
        title="Boards"
        headerAction={
          boards.data?.canManage ? (
            <Button id="integrations.boards.new" size="xs" variant="outline" onClick={() => setMaking(true)}>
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
              <Button size="xs" variant="outline" disabled={boards.isFetching} onClick={() => void boards.refetch()}>
                {boards.isFetching ? "Trying…" : "Try again"}
              </Button>
            </div>
          ) : (
            <SettingsNote>Loading boards...</SettingsNote>
          )}
        </SettingsGroup>
      )}
      {making && boards.data ? <NewBoardDialog list={boards.data} onClose={() => setMaking(false)} /> : null}
      {boards.data ? <OtherMachines canManage={boards.data.canManage} /> : null}
    </section>
  );
}

/** The boards on each connected machine's own computer, a group for each, as the machine last said (ADR 0038). */
function OtherMachines({ canManage }: { canManage: boolean }) {
  const places = machinePlaces(useFleet().data?.machines ?? []);
  if (places.length === 0) return null;
  return (
    <div id="integrations.boards.machines" className="flex scroll-mt-4 flex-col gap-5 pt-3">
      {places.map((place) => (
        <MachineBoardsSection key={place.id} place={place} canManage={canManage} />
      ))}
    </div>
  );
}

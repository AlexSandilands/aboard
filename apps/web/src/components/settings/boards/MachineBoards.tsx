import { BoardName, typedBoardName, type LocalBoardChange, type MachineLocalBoard } from "@repo/contracts";
import { PencilIcon, PlusIcon } from "lucide-react";
import { useId, useState } from "react";
import { BoardDot } from "~/components/boards/BoardDot";
import { boardFacts, deleteText, nameProblem, newBoardColor } from "~/components/boards/boards.logic";
import {
  machineBoardActions,
  onMachine,
  placeBoards,
  placeStatus,
  type MachinePlace,
} from "~/components/boards/machineBoards.logic";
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
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { cn } from "~/lib/utils";
import { useChangeMachineBoard } from "~/state/fleet";
import { Callout, Hint, ToneBadge } from "../fleet/parts";
import { SettingsGroup, SettingsNote, SettingsSectionHeader, StatusDot } from "../settingsLayout";

// The boards on a connected machine's own computer, on the Boards page (docs/features/boards.md#boards-on-other-machines).
// Every change is the machine's to make, by its own rules: each question names it, and its refusal is shown where it
// was asked.

type Change = ReturnType<typeof useChangeMachineBoard>;

const Refusal = ({ error }: { error: Error | null }) =>
  error ? (
    <p role="alert" className="font-medium break-words text-destructive-foreground">
      {error.message}
    </p>
  ) : null;

function RenameField({
  place,
  board,
  change,
  onDone,
}: {
  place: MachinePlace;
  board: MachineLocalBoard;
  change: Change;
  onDone: () => void;
}) {
  const [name, setName] = useState(board.name);
  const problem = nameProblem(name, place.localBoards.boards, board.id);
  const save = () => {
    const next = name.trim();
    if (next && next !== board.name && !problem) {
      change.mutate({ id: place.id, change: { action: "update", boardId: board.id, board: { name: next } } });
    }
    onDone();
  };
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <Input
        size="sm"
        autoFocus
        autoComplete="off"
        className="max-w-72"
        aria-label={`New name for ${board.name} on ${place.name}`}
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

function ArchiveCallout({
  place,
  board,
  change,
  onDone,
}: {
  place: MachinePlace;
  board: MachineLocalBoard;
  change: Change;
  onDone: () => void;
}) {
  return (
    <Callout tone="warning">
      <p>
        <strong className="font-semibold">
          Archive {board.name} on {place.name}?
        </strong>{" "}
        {onMachine(place.name)} It stays there and can still be read, but nothing runs on it and nothing can be changed.
        You can restore it at any time.
      </p>
      <Refusal error={change.error} />
      <div className="flex flex-wrap gap-2">
        <Button
          size="xs"
          disabled={change.isPending}
          onClick={() =>
            change.mutate({ id: place.id, change: { action: "archive", boardId: board.id } }, { onSuccess: onDone })
          }
        >
          {change.isPending ? "Archiving…" : `Archive on ${place.name}`}
        </Button>
        <Button size="xs" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
      </div>
    </Callout>
  );
}

function DeleteCallout({
  place,
  board,
  change,
  onDone,
}: {
  place: MachinePlace;
  board: MachineLocalBoard;
  change: Change;
  onDone: () => void;
}) {
  const [typed, setTyped] = useState("");
  const fieldId = useId();
  const matches = typedBoardName(typed, board.name);
  const submit = () =>
    matches &&
    !change.isPending &&
    change.mutate(
      { id: place.id, change: { action: "delete", boardId: board.id, name: typed } },
      { onSuccess: onDone },
    );
  return (
    <Callout tone="error">
      <p>
        <strong className="font-semibold">
          Delete {board.name} from {place.name}?
        </strong>{" "}
        {onMachine(place.name)} {deleteText(board, { inCloud: false, bucket: false, elsewhere: true })}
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
            change.reset();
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
      <Refusal error={change.error} />
      <div className="flex flex-wrap gap-2">
        <Button size="xs" variant="destructive" disabled={!matches || change.isPending} onClick={submit}>
          {change.isPending ? "Deleting…" : `Delete from ${place.name}`}
        </Button>
        <Button size="xs" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
      </div>
    </Callout>
  );
}

function MachineBoardRow({
  place,
  board,
  canManage,
}: {
  place: MachinePlace;
  board: MachineLocalBoard;
  canManage: boolean;
}) {
  const [doing, setDoing] = useState<"rename" | "archive" | "delete" | null>(null);
  // One for each row, so a refusal shows beside the board it is about.
  const change = useChangeMachineBoard();
  const can = machineBoardActions(board, place.localBoards, canManage);
  const done = () => setDoing(null);
  const toggle = (what: "archive" | "delete") => {
    change.reset();
    setDoing(doing === what ? null : what);
  };
  const send = (next: LocalBoardChange) => change.mutate({ id: place.id, change: next });
  const archived = board.state === "archived";
  // A question whose action the machine can't take now (it went away meanwhile) is closed, and the answer to what was
  // sent from it, when it comes, shows on the row.
  const asking = (doing === "archive" && can.archive) || (doing === "delete" && can.delete) || doing === "rename";
  return (
    <li className="flex flex-col gap-2 px-3 py-2 sm:px-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <div className={cn("min-w-0 flex-1 basis-64", archived && "opacity-60 grayscale")}>
          {doing === "rename" ? (
            <RenameField place={place} board={board} change={change} onDone={done} />
          ) : (
            <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              <span className="flex min-w-0 items-center gap-1.5">
                {can.rename ? (
                  <Popover>
                    <PopoverTrigger
                      aria-label={`Colour of ${board.name} on ${place.name}`}
                      title="Change colour"
                      className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-full outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <BoardDot color={board.color} />
                    </PopoverTrigger>
                    <PopoverPopup align="start" width="sm" padding="compact">
                      <HueSwatches
                        hue={board.color}
                        onPick={(color) => send({ action: "update", boardId: board.id, board: { color } })}
                      />
                    </PopoverPopup>
                  </Popover>
                ) : (
                  <span className="flex size-5 shrink-0 items-center justify-center">
                    <BoardDot color={board.color} />
                  </span>
                )}
                <span className="min-w-0 text-sm font-medium break-words">{board.name}</span>
                {can.rename ? (
                  <Button
                    size="icon-micro"
                    variant="ghost-muted"
                    aria-label={`Rename ${board.name} on ${place.name}`}
                    onClick={() => setDoing("rename")}
                  >
                    <PencilIcon className="size-3" />
                  </Button>
                ) : null}
              </span>
              {archived ? <ToneBadge tone="info">Archived</ToneBadge> : null}
              {board.error ? <ToneBadge tone="error">Couldn&apos;t be opened</ToneBadge> : null}
            </span>
          )}
          <p className="ps-6.5 text-xs text-muted-foreground tabular-nums">{boardFacts(board).join(" · ")}</p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {can.restore || can.retry ? (
            <Button
              size="xs"
              variant="outline"
              disabled={change.isPending}
              aria-label={`${can.retry ? "Try again to open" : "Restore"} ${board.name} on ${place.name}`}
              onClick={() => send({ action: "restore", boardId: board.id })}
            >
              {can.retry ? (change.isPending ? "Trying…" : "Try again") : change.isPending ? "Restoring…" : "Restore"}
            </Button>
          ) : null}
          {can.archive ? (
            <Button
              size="xs"
              variant="outline"
              aria-label={`Archive ${board.name} on ${place.name}`}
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
              aria-label={`Delete ${board.name} from ${place.name}`}
              aria-expanded={doing === "delete"}
              onClick={() => toggle("delete")}
            >
              Delete…
            </Button>
          ) : null}
        </div>
      </div>
      {/* A refusal of "Try again" repeats why it couldn't be opened, so it takes that message's place. */}
      {board.error && !(!asking && change.error) ? (
        <Callout tone="error">
          <p className="break-words">{board.error}</p>
        </Callout>
      ) : null}
      {!asking && change.error ? (
        <Callout tone="error">
          <Refusal error={change.error} />
        </Callout>
      ) : null}
      {doing === "archive" && can.archive ? (
        <ArchiveCallout place={place} board={board} change={change} onDone={done} />
      ) : null}
      {doing === "delete" && can.delete ? (
        <DeleteCallout place={place} board={board} change={change} onDone={done} />
      ) : null}
    </li>
  );
}

/** Makes a board on the machine's computer. It isn't opened from here: that is the app's on that computer. */
function NewMachineBoardDialog({ place, onClose }: { place: MachinePlace; onClose: () => void }) {
  const boards = place.localBoards.boards;
  const [name, setName] = useState("");
  const [color, setColor] = useState(() => newBoardColor({ boards }));
  const change = useChangeMachineBoard();
  const nameId = useId();
  const problem = nameProblem(name, boards) ?? change.error?.message ?? null;
  const ready = BoardName.safeParse(name).success && !nameProblem(name, boards) && !change.isPending;
  const submit = () => {
    if (ready) {
      change.mutate(
        { id: place.id, change: { action: "create", board: { name: name.trim(), color } } },
        { onSuccess: onClose },
      );
    }
  };
  const from = boards.find(({ isDefault }) => isDefault)?.name;
  return (
    <Dialog open onOpenChange={(next) => !next && !change.isPending && onClose()}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>New board on {place.name}</DialogTitle>
          <DialogDescription>
            It is stored on {place.name}, with its own projects, tasks and settings, and is opened there.
          </DialogDescription>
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
                onChange={(e) => {
                  setName(e.target.value);
                  change.reset();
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
            <HueSwatches hue={color} onPick={setColor} />
          </div>
          <Hint>
            It starts with the settings of {from ?? "the default board there"}, and its Sail is off until it is set up
            there.
          </Hint>
        </DialogPanel>
        <DialogFooter>
          <Button size="sm" variant="outline" disabled={change.isPending} onClick={onClose}>
            Cancel
          </Button>
          <Button size="sm" disabled={!ready} onClick={submit}>
            {change.isPending ? "Making it…" : `Make on ${place.name}`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/** One machine's boards: grayed out, with when it was last seen and nothing to press, while they can't be changed. */
export function MachineBoardsSection({ place, canManage }: { place: MachinePlace; canManage: boolean }) {
  const [making, setMaking] = useState(false);
  const status = placeStatus(place);
  const boards = placeBoards(place.localBoards);
  return (
    <section aria-label={`Boards on ${place.name}`} className="space-y-2.5">
      <SettingsSectionHeader
        title={place.name}
        status={<StatusDot tone={status.online ? "success" : "muted"} label={status.label} />}
        headerAction={
          canManage ? (
            <Button
              size="xs"
              variant="outline"
              disabled={!place.localBoards.live}
              aria-label={`New board on ${place.name}`}
              onClick={() => setMaking(true)}
            >
              <PlusIcon /> New board…
            </Button>
          ) : null
        }
      />
      <p className="-mt-1.5 px-3 text-xs text-muted-foreground sm:px-4">{status.text}</p>
      <SettingsGroup className={cn(!place.localBoards.live && "opacity-60 grayscale")}>
        {boards.length > 0 ? (
          <ul className="flex flex-col divide-y divide-border/50">
            {boards.map((board) => (
              <MachineBoardRow key={board.id} place={place} board={board} canManage={canManage} />
            ))}
          </ul>
        ) : (
          <SettingsNote>{status.empty}</SettingsNote>
        )}
      </SettingsGroup>
      {making ? <NewMachineBoardDialog place={place} onClose={() => setMaking(false)} /> : null}
    </section>
  );
}

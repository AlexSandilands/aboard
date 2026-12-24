import type { BackupTaskNumber, RestoreTasksResult } from "@repo/contracts";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { Alert, AlertAction, AlertDescription } from "~/components/ui/alert";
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
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "~/components/ui/select";
import { Spinner } from "~/components/ui/spinner";
import { toastManager } from "~/components/ui/toast";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { useNow } from "~/hooks/useNow";
import {
  backedUpBoardsQuery,
  useBackupDiff,
  useBackupHistory,
  useRestoreBoard,
  useRestoreTasks,
} from "~/state/backups";
import { readNow, useBringingSail } from "~/state/boardFiles";
import { useBoards } from "~/state/boards";
import { SailWillPause } from "../boards/boardsComing";
import { goneBoards } from "./backups.logic";
import {
  boardChoices,
  canRestore,
  chosenCommit,
  firstChoice,
  movedAwayBoards,
  movedAwayWarning,
  taskHeldBack,
  timeChoices,
  wholeBoardLine,
} from "./restoreDialog.logic";

/** Brings something back from the backup: of which board, from when, and what. */
export function RestoreDialog({
  starter,
  onFound,
  onClose,
}: {
  /** Whether the only board here is the empty one Cortex started with. */
  starter: boolean;
  /** To bring back boards that aren't on Cortex, several at once. */
  onFound: () => void;
  onClose: () => void;
}) {
  const [chosen, setChosen] = useState("");
  const [time, setTime] = useState("");
  const [tab, setTab] = useState<"tasks" | "board">("tasks");
  const [picked, setPicked] = useState<ReadonlySet<BackupTaskNumber>>(new Set());
  const [refused, setRefused] = useState<RestoreTasksResult["results"]>([]);
  const now = useNow(60_000);
  const list = useBoards().data;
  const boards = useQuery(backedUpBoardsQuery);
  const folder = chosen || (boards.data ? firstChoice(boards.data, list?.current) : "");
  const board = boards.data?.find((b) => b.folder === folder);
  const history = useBackupHistory(folder);
  const commit = chosenCommit(time, history.data ?? []);
  const here = board !== undefined && board.boardId !== null;
  const diff = useBackupDiff(folder, commit, here);
  const restoreTasks = useRestoreTasks();
  const restoreBoard = useRestoreBoard();
  const busy = restoreTasks.isPending || restoreBoard.isPending;
  const sail = useBringingSail(busy);
  // One that isn't here has nothing to put single tasks back on.
  const what = here ? tab : "board";
  const readOnly = here && board.archived;
  const compared = readNow(diff);
  // An archived board can't open in its place. As it was asked for while it comes: that takes the starter board away.
  const replaceStarter = restoreBoard.isPending
    ? restoreBoard.variables.replaceStarter
    : starter && board !== undefined && !here && !board.archived;
  const gone = boards.data ? goneBoards(boards.data).length : 0;
  const error = boards.error ?? history.error ?? (here ? diff.error : null) ?? restoreTasks.error ?? restoreBoard.error;

  const startOver = () => {
    setPicked(new Set());
    setRefused([]);
    restoreTasks.reset();
    restoreBoard.reset();
  };
  const toggle = (number: BackupTaskNumber) =>
    setPicked((was) => {
      const next = new Set(was);
      if (!next.delete(number)) next.add(number);
      return next;
    });
  const go = () => {
    const source = { folder, commit };
    if (what === "board") {
      return restoreBoard.mutate(
        { ...source, replaceStarter },
        {
          onSuccess: ({ board: { name }, added, safetyCopy }) => {
            toastManager.add({
              type: "success",
              title: added ? `${name} is back` : `${name} is back as it was`,
              ...(safetyCopy ? { description: `How it was before is kept at ${safetyCopy}` } : {}),
            });
            onClose();
          },
        },
      );
    }
    setRefused([]);
    restoreTasks.mutate(
      { ...source, numbers: [...picked] },
      {
        onSuccess: ({ results }) => {
          const failed = results.filter(({ ok }) => !ok);
          const done = results.length - failed.length;
          if (done > 0) {
            toastManager.add({ type: "success", title: done === 1 ? "1 task restored" : `${done} tasks restored` });
          }
          if (failed.length === 0) return onClose();
          setPicked(new Set(failed.map(({ number }) => number)));
          setRefused(failed);
        },
      },
    );
  };

  return (
    // It stays open while it restores: closed, it would lose the answer.
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Restore from a backup</DialogTitle>
          <DialogDescription>Pick a board and a time, then what to bring back.</DialogDescription>
        </DialogHeader>
        <DialogPanel className="flex flex-col gap-4 text-sm">
          {gone > 0 ? (
            <p className="text-xs text-muted-foreground">
              {gone === 1 ? "1 board in the backup isn't here now." : `${gone} boards in the backup aren't here now.`}{" "}
              <button type="button" className={LINK_CLASS} disabled={busy} onClick={onFound}>
                {gone === 1 ? "Bring it back…" : "Bring them back…"}
              </button>
            </p>
          ) : null}
          <div className="grid gap-3 sm:grid-cols-2">
            <Pick
              label="Board"
              items={boardChoices(boards.data ?? [])}
              value={folder}
              disabled={busy}
              onPick={(next) => {
                setChosen(next);
                setTime("");
                startOver();
              }}
            />
            <Pick
              label="From"
              items={timeChoices(history.data ?? [], now)}
              value={commit}
              disabled={busy}
              onPick={(next) => {
                setTime(next);
                startOver();
              }}
            />
          </div>
          {history.hasNextPage ? (
            <p className="text-xs text-muted-foreground">
              These are the latest {history.data?.length} backups.{" "}
              <button
                type="button"
                className={LINK_CLASS}
                disabled={busy || history.isFetching}
                onClick={() => void history.fetchNextPage()}
              >
                {history.isFetchingNextPage ? "Getting earlier ones…" : "Show earlier ones"}
              </button>
            </p>
          ) : null}
          {here && !readOnly ? (
            <ToggleGroup
              aria-label="What to restore"
              value={[tab]}
              onValueChange={(next) => {
                if (next[0] === "tasks" || next[0] === "board") setTab(next[0]);
              }}
            >
              <Toggle value="tasks">Some tasks</Toggle>
              <Toggle value="board">The whole board</Toggle>
            </ToggleGroup>
          ) : null}
          {!board || !commit ? (
            error ? null : boards.data && history.data ? (
              <p className="text-muted-foreground">There is no backup to restore from yet.</p>
            ) : (
              <Spinner />
            )
          ) : readOnly ? (
            <Note>{board.name} is archived, so it is read-only. Restore it on the Boards page first.</Note>
          ) : what === "board" ? (
            <>
              <Note>
                {wholeBoardLine(board.name, {
                  here,
                  others: (list?.boards.length ?? 1) > 1,
                  replacesStarter: replaceStarter,
                })}
              </Note>
              {here && diff.data?.tasks.some((task) => task.movedAway) ? (
                <Note>{movedAwayWarning(movedAwayBoards(diff.data.tasks))}</Note>
              ) : null}
              {here && !compared && !diff.error ? (
                <p className="flex items-center gap-2 text-muted-foreground">
                  <Spinner className="size-4" />
                  Comparing the backup with the board…
                </p>
              ) : null}
              {!here && sail !== "paused" ? <SailWillPause /> : null}
            </>
          ) : diff.data ? (
            diff.data.tasks.length === 0 ? (
              <p className="text-muted-foreground">Every task in this backup is on the board as it was then.</p>
            ) : (
              <ul
                aria-label="Tasks in this backup"
                className="m-0 max-h-72 list-none divide-y divide-border/50 overflow-y-auto rounded-xl border p-0"
              >
                {diff.data.tasks.map((task) => {
                  const heldBack = taskHeldBack(task);
                  const why = refused.find(({ number }) => number === task.number)?.error;
                  return (
                    <li key={task.taskId}>
                      <label
                        className={`flex items-center gap-3 px-3 py-2.5 ${heldBack ? "opacity-70" : "cursor-pointer"}`}
                      >
                        <input
                          type="checkbox"
                          className="size-4 shrink-0 accent-primary"
                          checked={picked.has(task.number)}
                          disabled={heldBack !== null || busy}
                          onChange={() => toggle(task.number)}
                        />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate" title={task.title}>
                            {/* The backup's number already carries a machine's prefix ("E7"). */}
                            <span className="text-muted-foreground tabular-nums">#{task.number}</span> {task.title}
                          </span>
                          {heldBack ? <span className="block text-xs text-muted-foreground">{heldBack}</span> : null}
                          {why ? (
                            <span className="block text-xs break-words text-destructive-foreground">{why}</span>
                          ) : null}
                        </span>
                        <span className="shrink-0 text-xs text-muted-foreground">
                          {task.change === "missing" ? "Deleted since" : "Changed since"}
                        </span>
                      </label>
                    </li>
                  );
                })}
              </ul>
            )
          ) : diff.error ? null : (
            <Spinner />
          )}
          {error ? (
            <Alert variant="error">
              <AlertDescription className="break-words">{error.message}</AlertDescription>
              {error === diff.error ? (
                <AlertAction>
                  <Button size="xs" variant="outline" disabled={diff.isFetching} onClick={() => void diff.refetch()}>
                    {diff.isFetching ? "Trying again…" : "Try again"}
                  </Button>
                </AlertAction>
              ) : null}
            </Alert>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <Button size="sm" variant="outline" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button
            size="sm"
            variant={what === "board" && here ? "destructive" : "default"}
            disabled={
              busy || readOnly || !board || !commit || !canRestore(what, { here, compared, picked: picked.size })
            }
            onClick={go}
          >
            {busy
              ? "Restoring…"
              : what === "board"
                ? here
                  ? "Restore the board"
                  : "Bring back the board"
                : picked.size > 1
                  ? `Restore ${picked.size} tasks`
                  : "Restore"}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

const LINK_CLASS =
  "cursor-pointer rounded-sm text-foreground/80 underline underline-offset-2 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring";

const Note = ({ children }: { children: ReactNode }) => (
  <p className="rounded-xl border border-warning/30 bg-warning/8 px-3 py-2.5 text-sm break-words">{children}</p>
);

function Pick({
  label,
  items,
  value,
  disabled,
  onPick,
}: {
  label: string;
  items: Array<{ value: string; label: string }>;
  value: string;
  disabled: boolean;
  onPick: (next: string) => void;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="text-xs font-medium text-foreground/80">{label}</span>
      <Select items={items} value={value} disabled={disabled} onValueChange={(next) => next && onPick(next)}>
        <SelectTrigger size="sm" aria-label={label}>
          <SelectValue />
        </SelectTrigger>
        <SelectPopup>
          {items.map((item) => (
            <SelectItem key={item.value} value={item.value}>
              {item.label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}

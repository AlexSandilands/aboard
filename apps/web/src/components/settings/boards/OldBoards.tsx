import { holdsLine, pausesSail, typedPathMatches, type OldBoard, type OldBoardsView } from "@repo/contracts";
import { useLocation } from "@tanstack/react-router";
import { FolderInputIcon } from "lucide-react";
import { useEffect, useId, useState, type ReactNode } from "react";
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
import { clearSettledError } from "~/lib/request.logic";
import {
  readNow,
  useBringingSail,
  useBringOldBoards,
  useDismissOldBoards,
  useOldBoards,
  useRemoveOldFolder,
} from "~/state/boardFiles";
import { useBoards } from "~/state/boards";
import { Callout } from "../fleet/parts";
import { LineCard } from "../shell/listRows";
import { oldBoardsLeft, oldBoardsOffer, oldBoardsState, openedByFirstRun } from "./boardFiles.logic";
import { BroughtList, combinedLines, ComingBoard, ComingBoards, SailWillPause, UnreadableBoards } from "./boardsComing";
import type { SettingId } from "~/components/settings/shell/settingsIndex.logic";

type FoundOldBoards = Extract<OldBoardsView, { found: true }>;
type Brought = NonNullable<FoundOldBoards["brought"]>;

/** A folder read before, or none, answers at once: the line isn't shown only to go again. */
const READING_SHOWN_AFTER_MS = 500;

/** Said before a first run's bring, which deletes the starter board with whatever it holds but tasks and projects. */
const STARTER_MAKES_WAY =
  "The board you started with makes way for them, with its settings, while it has no task or project of its own.";

/**
 * The boards of the board server this computer ran before Cortex, read from its folder: a line above the list while
 * there is something to do about them, whose window brings them in and then has what is left
 * (docs/features/board-moves.md#migrating-into-cortex).
 */
export function OldBoards() {
  const view = useOldBoards();
  // Opened by the desktop's first run, the window is open already, and the bring takes the starter board's place.
  const fromFirstRun = useLocation({ select: (l) => openedByFirstRun(l.search) });
  const linkedTo = useLocation({ select: (l) => l.hash === "server.boards.old" });
  const bring = useBringOldBoards({ replaceStarter: fromFirstRun });
  const [open, setOpen] = useState(fromFirstRun);
  const [removing, setRemoving] = useState(false);
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), READING_SHOWN_AFTER_MS);
    return () => clearTimeout(timer);
  }, []);
  const state = oldBoardsState(view);
  if (state === null) return null;
  // One linked to is there from the first frame, so the link lands on it however late the report comes.
  if (state === "reading" && !(slow || fromFirstRun || linkedTo)) return null;
  const data = view.data?.found ? view.data : null;
  const tryAgain = (
    <Button size="sm" variant="outline" disabled={view.isFetching} onClick={() => void view.refetch()}>
      {view.isFetching ? "Trying…" : "Try again"}
    </Button>
  );
  const close = () => {
    setOpen(false);
    clearSettledError(bring);
  };
  return (
    <>
      {/* Its id was a section's, and links to it still land here. */}
      <div id={"server.boards.old" satisfies SettingId} className="scroll-mt-4">
        {data?.brought ? (
          <LineCard
            icon={FolderInputIcon}
            {...oldBoardsLeft(data.brought, { removed: data.removed, unreadable: data.report.unreadable.length })}
          >
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setOpen(true);
                // What keeps the folder from being removed changes outside this page.
                void view.refetch();
              }}
            >
              What&apos;s left…
            </Button>
          </LineCard>
        ) : state === "ready" && data ? (
          <LineCard icon={FolderInputIcon} {...oldBoardsOffer(data.report)}>
            <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
              {data.report.boards.length > 0 ? "Bring them in…" : "See why…"}
            </Button>
          </LineCard>
        ) : state === "reading" ? (
          <LineCard
            icon={FolderInputIcon}
            title="Looking for boards from before Cortex"
            line="Reading the old folder on this computer. This can take a while."
          >
            <Spinner className="size-4 text-muted-foreground" />
          </LineCard>
        ) : (
          <LineCard
            icon={FolderInputIcon}
            tone="warning"
            title="Your boards from before Cortex can't be brought in yet"
            line={data?.report.refusal ?? view.error?.message}
          >
            {tryAgain}
          </LineCard>
        )}
      </div>
      {!open || !data ? null : data.brought ? (
        removing ? (
          <RemoveFolderDialog
            dir={data.report.dataDir}
            warnings={data.warnings}
            onClose={() => setRemoving(false)}
            onRemoved={() => {
              setRemoving(false);
              setOpen(false);
            }}
          />
        ) : (
          <LeftWindow
            data={data}
            brought={data.brought}
            current={readNow(view)}
            unread={view.error ? { message: view.error.message, tryAgain } : null}
            onRemove={() => setRemoving(true)}
            onClose={close}
          />
        )
      ) : state === "ready" ? (
        <BringWindow
          report={data.report}
          replacesStarter={fromFirstRun}
          busy={bring.isPending}
          error={bring.error}
          onBring={() => bring.mutate()}
          onClose={close}
        />
      ) : null}
    </>
  );
}

/** What to know of a board before it comes. */
function notesOf({ projects, counts: { machineNumbered }, missingImages }: OldBoard): string[] {
  return [
    ...combinedLines(projects),
    ...(machineNumbered > 0
      ? [
          `${machineNumbered === 1 ? "One task" : `${machineNumbered} tasks`} numbered on a machine (such as #E7) get${
            machineNumbered === 1 ? "s a new number" : " new numbers"
          }. The old ${machineNumbered === 1 ? "one still finds it" : "ones still find them"}.`,
        ]
      : []),
    ...(missingImages > 0
      ? [
          `${missingImages === 1 ? "One image has" : `${missingImages} images have`} no file in the folder, so won't open.`,
        ]
      : []),
  ];
}

function BringWindow({
  report,
  replacesStarter,
  busy,
  error,
  onBring,
  onClose,
}: {
  report: FoundOldBoards["report"];
  replacesStarter: boolean;
  busy: boolean;
  error: Error | null;
  onBring: () => void;
  onClose: () => void;
}) {
  const sail = useBringingSail(busy);
  const { boards, unreadable, movedAlready, dataDir } = report;
  return (
    // It stays open while it brings them: closed, it would lose the answer.
    <Dialog open onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogPopup showCloseButton={false} className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {boards.length === 0
              ? "No board can be brought in"
              : `Bring in ${boards.length === 1 ? "1 board" : `${boards.length} boards`}`}
          </DialogTitle>
          <DialogDescription className="wrap-anywhere">
            {boards.length === 0
              ? `Those in ${dataDir} can't be read. The folder stays as it is.`
              : `${boards.length === 1 ? "It's" : "They're"} copied from ${dataDir}, which stays as it is.${
                  replacesStarter ? ` ${STARTER_MAKES_WAY}` : ""
                }`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="flex flex-col gap-3 text-sm">
          {boards.length > 0 ? (
            <ComingBoards label="Boards in the old folder">
              {boards.map((board) => (
                <ComingBoard
                  key={board.id}
                  name={board.name}
                  color={board.color}
                  archived={board.archived}
                  line={holdsLine(board.counts)}
                  notes={notesOf(board)}
                  held={board.held}
                />
              ))}
            </ComingBoards>
          ) : null}
          <UnreadableBoards lines={unreadable} />
          {movedAlready.length > 0 ? (
            <p className="text-xs text-muted-foreground">
              On a Cortex already, so not brought in: {movedAlready.join(", ")}.
            </p>
          ) : null}
          {boards.length > 0 && pausesSail(sail, boards) ? <SailWillPause /> : null}
          {error ? (
            <Callout tone="error">
              <p role="alert" className="wrap-anywhere">
                {error.message}
              </p>
            </Callout>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <Button size="sm" variant="outline" disabled={busy} onClick={onClose}>
            {boards.length > 0 ? "Cancel" : "Close"}
          </Button>
          {boards.length > 0 ? (
            <Button size="sm" disabled={busy} onClick={onBring}>
              {busy ? <Spinner className="size-3.5" /> : null}
              {busy ? "Bringing them in…" : boards.length === 1 ? "Bring it in" : "Bring them in"}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/** What came, what is left to do by hand, and Remove the old folder; Dismiss once that is gone. */
function LeftWindow({
  data: { report, removed },
  brought,
  current,
  unread,
  onRemove,
  onClose,
}: {
  data: FoundOldBoards;
  brought: Brought;
  /** `data` is as the folder is now. Until then what removing it would lose isn't known, so it can't be removed. */
  current: boolean;
  /** Why the folder couldn't be read again. */
  unread: { message: string; tryAgain: ReactNode } | null;
  onRemove: () => void;
  onClose: () => void;
}) {
  const dismiss = useDismissOldBoards();
  const colors = new Map(useBoards().data?.boards.map(({ id, color }) => [id, color]));
  // Once its boards are here, a refusal says why the folder can't be removed.
  const refusal = removed || unread ? null : report.refusal;
  const { title } = oldBoardsLeft(brought, { removed, unreadable: report.unreadable.length });
  return (
    <Dialog open onOpenChange={(next) => !next && !dismiss.isPending && onClose()}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription className="wrap-anywhere">
            {removed
              ? "The old folder is gone. Dismiss this once you have done what is left."
              : `Copied from ${report.dataDir}, which stays until you remove it.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="flex flex-col gap-3 text-sm">
          {/* Its worktrees went with the folder: there is nothing left to commit or copy. */}
          <BroughtList
            brought={removed ? { ...brought, worktrees: [] } : brought}
            colors={colors}
            dismissing={removed}
          />
          <UnreadableBoards lines={report.unreadable} />
          {refusal ? (
            <Callout tone="warning">
              <p className="wrap-anywhere">The old folder can&apos;t be removed yet. {refusal}</p>
            </Callout>
          ) : null}
          {unread && !removed ? (
            <Callout tone="warning">
              <p className="wrap-anywhere">
                The old folder couldn&apos;t be checked, so it can&apos;t be removed yet. {unread.message}
              </p>
              <div>{unread.tryAgain}</div>
            </Callout>
          ) : null}
          {dismiss.error ? (
            <Callout tone="error">
              <p role="alert" className="wrap-anywhere">
                {dismiss.error.message}
              </p>
            </Callout>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          {removed ? (
            <Button
              size="sm"
              disabled={dismiss.isPending}
              onClick={() =>
                dismiss.mutate(
                  { shown: Object.fromEntries(brought.boards.map((b) => [b.id, b.folders])) },
                  { onSuccess: onClose },
                )
              }
            >
              {dismiss.isPending ? "Dismissing…" : "Dismiss"}
            </Button>
          ) : (
            <Button size="sm" variant="destructive-outline" disabled={!current || refusal !== null} onClick={onRemove}>
              Remove the old folder…
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function RemoveFolderDialog({
  dir,
  warnings,
  onClose,
  onRemoved,
}: {
  dir: string;
  /** What removing it would lose, as the server said: shown, then sent with the removal. */
  warnings: readonly string[];
  onClose: () => void;
  onRemoved: () => void;
}) {
  const remove = useRemoveOldFolder();
  const [typed, setTyped] = useState("");
  const inputId = useId();
  const ready = typedPathMatches(typed, dir) && !remove.isPending;
  const submit = () => {
    if (ready) remove.mutate({ typed, warned: [...warnings] }, { onSuccess: onRemoved });
  };
  return (
    <Dialog open onOpenChange={(next) => !next && !remove.isPending && onClose()}>
      <DialogPopup showCloseButton={false} className="max-w-md">
        <DialogHeader>
          <DialogTitle>Remove the old folder?</DialogTitle>
          <DialogDescription>
            This deletes the old board server&apos;s folder with everything in it: its boards, images, worktrees and
            settings. The boards here stay as they are. This can&apos;t be undone.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="flex flex-col gap-3 text-sm">
          {warnings.length > 0 ? (
            <Callout tone="warning">
              <p>It still has what isn&apos;t here:</p>
              <ul className="flex flex-col gap-1 text-xs">
                {warnings.map((line) => (
                  <li key={line} className="wrap-anywhere">
                    {line}
                  </li>
                ))}
              </ul>
            </Callout>
          ) : null}
          <div className="flex flex-col gap-1">
            <label htmlFor={inputId} className="text-xs">
              Type <span className="font-mono break-all select-all">{dir}</span> to remove it.
            </label>
            <Input
              id={inputId}
              size="sm"
              autoFocus
              autoComplete="off"
              spellCheck={false}
              value={typed}
              disabled={remove.isPending}
              onChange={(e) => {
                setTyped(e.target.value);
                clearSettledError(remove);
              }}
              onKeyDown={(e) => e.key === "Enter" && submit()}
            />
          </div>
          {remove.error ? (
            <p role="alert" className="font-medium wrap-anywhere text-destructive-foreground">
              {remove.error.message}
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <Button size="sm" variant="outline" disabled={remove.isPending} onClick={onClose}>
            Cancel
          </Button>
          <Button size="sm" variant="destructive" disabled={!ready} onClick={submit}>
            {remove.isPending ? "Removing…" : "Remove"}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

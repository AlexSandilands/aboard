import {
  BOARD_FILE_EXTENSION,
  broughtBoardLine,
  migrationProjectLine,
  oldFolderSummary,
  oldWorktreeWork,
  type BroughtBoards,
  type OldBoard,
  type OldBoardsView,
  type OldFolderReport,
  typedPathMatches,
} from "@repo/contracts";
import { DownloadIcon, FolderInputIcon, UploadIcon } from "lucide-react";
import { useLocation } from "@tanstack/react-router";
import { useId, useRef, useState } from "react";
import { BoardDot } from "~/components/boards/BoardDot";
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
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "~/components/ui/select";
import { Spinner } from "~/components/ui/spinner";
import { useBoards } from "~/state/boards";
import {
  exportHref,
  useBringOldBoards,
  useDismissOldBoards,
  useImportBoardFile,
  useOldBoards,
  useRemoveOldFolder,
} from "~/state/boardFiles";
import { Callout, Hint } from "../fleet/parts";
import { CommandSnippet, SettingsRow, SettingsSection } from "../shell/settingsLayout";
import { fileProblem, leftOutLine, oldBoardsRow, openedByFirstRun, sizeLine } from "./boardFiles.logic";

// Settings › Server › Boards on Cortex (docs/features/board-moves.md#migrating-into-cortex): the boards of the
// board server this computer ran before Cortex, brought in from its folder, and board files, exported from one Cortex or
// that folder and imported into another.

function BoardPlan({ board }: { board: OldBoard }) {
  return (
    <div className="flex flex-col gap-1.5 rounded-lg border border-border p-3">
      <p className="flex min-w-0 items-center gap-2">
        <BoardDot color={board.color} />
        <span className="truncate" title={broughtBoardLine(board)}>
          {broughtBoardLine(board)}
        </span>
      </p>
      <ul className="flex flex-col gap-0.5 text-xs text-muted-foreground">
        {board.projects.map((project) => (
          <li key={project.id} className={project.fate === "combined" ? "text-foreground" : "break-words"}>
            {migrationProjectLine(project)}
          </li>
        ))}
      </ul>
      {board.counts.machineNumbered > 0 ? (
        <Hint>
          {board.counts.machineNumbered === 1 ? "One task" : `${board.counts.machineNumbered} tasks`} numbered on a
          machine (such as #E7) get numbers of the board. Their old numbers still find them.
        </Hint>
      ) : null}
      {board.held.length > 0 ? (
        <ul className="list-disc ps-5 text-xs text-muted-foreground">
          {board.held.map((line) => (
            <li key={line} className="break-words">
              {line}
            </li>
          ))}
        </ul>
      ) : null}
      {board.missingImages > 0 ? (
        <Callout tone="warning">
          <p>
            {board.missingImages === 1 ? "One image has" : `${board.missingImages} images have`} no file in the folder.
            Its task keeps the link, which won&apos;t open.
          </p>
        </Callout>
      ) : null}
    </div>
  );
}

function Leftovers({ machines, worktrees }: Pick<OldFolderReport, "machines" | "worktrees">) {
  return (
    <>
      {machines.length > 0 ? (
        <div className="flex flex-col gap-1.5">
          <p className="font-medium">Machines</p>
          <p className="text-xs text-muted-foreground">Run this on each, with a code from Fleet › Add machine.</p>
          {machines.map((machine) => (
            <div key={machine.name} className="flex flex-col gap-1">
              <span className="truncate text-xs" title={machine.name}>
                {machine.name}
              </span>
              <CommandSnippet command={machine.command} />
            </div>
          ))}
        </div>
      ) : null}
      {worktrees.length > 0 ? (
        <Callout tone="warning">
          <p>
            {worktrees.length === 1 ? "A worktree has" : `${worktrees.length} worktrees have`} work nobody committed or
            pushed. They stay where they are; commit and push them, or copy them, before you remove the old folder.
          </p>
          <ul className="list-disc ps-5 text-xs">
            {worktrees.map((tree) => (
              <li key={tree.path} className="break-all">
                {tree.path}: {oldWorktreeWork(tree)}
              </li>
            ))}
          </ul>
        </Callout>
      ) : null}
    </>
  );
}

/** What was built, board by board, with what is left to do by hand. */
function Brought({ brought }: { brought: BroughtBoards }) {
  return (
    <div className="flex flex-col gap-3 text-sm">
      <ul className="flex flex-col gap-2">
        {brought.boards.map((board) => (
          <li key={board.id} className="flex flex-col gap-1 rounded-lg border border-border p-3">
            <div className="flex min-w-0 items-baseline justify-between gap-x-3">
              <span className="truncate font-medium" title={broughtBoardLine(board)}>
                {broughtBoardLine(board)}
              </span>
              <a className="shrink-0 text-xs underline" href={board.path} aria-label={`Open ${board.name}`}>
                Open
              </a>
            </div>
            {board.projects.some((p) => p.fate === "combined") ? (
              <ul className="text-xs text-muted-foreground">
                {board.projects
                  .filter((p) => p.fate === "combined")
                  .map((project) => (
                    <li key={project.id} className="break-words">
                      {migrationProjectLine(project)}
                    </li>
                  ))}
              </ul>
            ) : null}
            {board.held.length > 0 ? (
              <ul className="list-disc ps-5 text-xs text-muted-foreground">
                {board.held.map((line) => (
                  <li key={line} className="break-words">
                    {line}
                  </li>
                ))}
              </ul>
            ) : null}
            {board.folders.length > 0 ? (
              <ul className="list-disc ps-5 text-xs text-muted-foreground">
                {board.folders.map((line) => (
                  <li key={line} className="break-words">
                    {line}
                  </li>
                ))}
              </ul>
            ) : null}
          </li>
        ))}
      </ul>
      <Hint>Sail is paused on every board: turn it on in Automations once you have looked these over.</Hint>
      <Leftovers machines={brought.machines} worktrees={brought.worktrees} />
    </div>
  );
}

function RemoveFolderDialog({
  dir,
  warnings,
  onClose,
}: {
  dir: string;
  /** What removing it would lose, as the server said: shown, then sent with the removal. */
  warnings: readonly string[];
  onClose: () => void;
}) {
  const remove = useRemoveOldFolder();
  const [typed, setTyped] = useState("");
  const inputId = useId();
  const ready = typedPathMatches(typed, dir) && !remove.isPending;
  const submit = () => {
    if (ready) remove.mutate({ typed, warned: [...warnings] }, { onSuccess: onClose });
  };
  return (
    <Dialog open onOpenChange={(next) => !next && !remove.isPending && onClose()}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>Remove the old folder?</DialogTitle>
          <DialogDescription>
            Deletes the old board server&apos;s folder with everything in it: its boards, images, worktrees and
            settings. The boards here stay as they are. This can&apos;t be undone.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="flex flex-col gap-2 text-sm">
          {warnings.length > 0 ? (
            <Callout tone="warning">
              <p>It still has what isn&apos;t here:</p>
              <ul className="list-disc ps-5 text-xs">
                {warnings.map((line) => (
                  <li key={line} className="break-words">
                    {line}
                  </li>
                ))}
              </ul>
            </Callout>
          ) : null}
          <label htmlFor={inputId} className="text-xs font-medium text-foreground/80">
            Type <span className="font-mono break-all select-all">{dir}</span> to remove it
          </label>
          <Input
            id={inputId}
            size="sm"
            autoComplete="off"
            spellCheck={false}
            value={typed}
            onChange={(e) => {
              setTyped(e.target.value);
              remove.reset();
            }}
            onKeyDown={(e) => e.key === "Enter" && submit()}
          />
          {remove.error ? (
            <p role="alert" className="text-xs font-medium text-destructive-foreground">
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

/** Said before a first run's bring, which deletes the starter board with whatever it holds but tasks and projects. */
const STARTER_MAKES_WAY =
  " The board you started with makes way for them, with its settings, while it has no task or project of its own.";

/**
 * The old board server's folder on this computer: what it holds, Bring them in, then what came and Remove. Bring them
 * in's row is there from the first frame, the same row while the folder is read, can't be, or is ready, so a link to it
 * (the first run's) lands on it however late the report comes.
 */
function OldBoardsSection() {
  const view = useOldBoards();
  // Opened by the desktop's first run, Bring them in takes the starter board's place.
  const fromFirstRun = useLocation({ select: (l) => openedByFirstRun(l.search) });
  const bring = useBringOldBoards({ replaceStarter: fromFirstRun });
  const [removing, setRemoving] = useState(false);
  const row = oldBoardsRow(view);
  if (row === null) return null;
  const data = view.data?.found ? view.data : null;
  return (
    <SettingsSection id="server.boards.old" title="Boards from before Cortex">
      {data ? <BroughtRow data={data} onRemove={() => setRemoving(true)} /> : null}
      {/* Brought once, its boards are here: bringing them again is refused while they are. */}
      {row === "brought" ? null : (
        <SettingsRow
          id="server.boards.old-bring"
          title={
            data ? (
              <span className="break-all">The boards in {data.report.dataDir}</span>
            ) : (
              "The old board server's boards"
            )
          }
          description={
            data
              ? // A refusal has a box of its own below.
                `${data.report.refusal ? "" : `${oldFolderSummary(data.report)} `}The folder is only read, and Sail pauses on every board.${fromFirstRun ? STARTER_MAKES_WAY : ""}`
              : row === "failed"
                ? null
                : "Reading its folder…"
          }
          control={
            data ? (
              <Button
                size="sm"
                disabled={data.report.refusal !== null || data.report.boards.length === 0 || bring.isPending}
                onClick={() => bring.mutate()}
              >
                {bring.isPending ? <Spinner className="size-3.5" /> : <FolderInputIcon />}
                {bring.isPending ? "Bringing them in…" : "Bring them in"}
              </Button>
            ) : row === "failed" ? (
              <Button size="sm" variant="outline" disabled={view.isFetching} onClick={() => void view.refetch()}>
                Try again
              </Button>
            ) : (
              <Spinner className="size-4" />
            )
          }
        >
          {data ? (
            <BringDetails report={data.report} error={bring.error} />
          ) : view.error ? (
            <p role="alert" className="mt-3 text-sm font-medium break-words text-destructive-foreground">
              {view.error.message}
            </p>
          ) : null}
        </SettingsRow>
      )}
      {removing && data ? (
        <RemoveFolderDialog dir={data.report.dataDir} warnings={data.warnings} onClose={() => setRemoving(false)} />
      ) : null}
    </SettingsSection>
  );
}

type FoundOldBoards = Extract<OldBoardsView, { found: true }>;

/**
 * What came from the old folder, and Remove the old folder while it is there. Once it is gone, this shows only while
 * something is left to do by hand, and Dismiss ends it.
 */
function BroughtRow({ data, onRemove }: { data: FoundOldBoards; onRemove: () => void }) {
  const { report, brought, removed } = data;
  const dismiss = useDismissOldBoards();
  return (
    <>
      {brought ? (
        <SettingsRow
          id="server.boards.old-brought"
          title="Brought in"
          description={`From ${report.dataDir} on ${new Date(brought.at).toLocaleString()}. ${
            removed
              ? "The old folder is gone: dismiss this once you have done what is left."
              : "The old folder stays as it was until you remove it."
          }`}
          control={
            removed ? (
              <Button
                size="sm"
                variant="ghost"
                disabled={dismiss.isPending}
                onClick={() =>
                  dismiss.mutate({ shown: Object.fromEntries(brought.boards.map((b) => [b.id, b.folders])) })
                }
              >
                Dismiss
              </Button>
            ) : (
              <Button size="sm" variant="destructive-outline" onClick={onRemove}>
                Remove the old folder…
              </Button>
            )
          }
        >
          <div className="mt-3 flex flex-col gap-3 text-sm">
            {/* Its worktrees went with the folder: there is nothing left to commit or copy. */}
            <Brought brought={removed ? { ...brought, worktrees: [] } : brought} />
            {report.unreadable.length > 0 ? (
              <Callout tone="warning">
                <p>Couldn&apos;t be read, so they weren&apos;t brought:</p>
                <ul className="list-disc ps-5 text-xs">
                  {report.unreadable.map((line) => (
                    <li key={line} className="break-words">
                      {line}
                    </li>
                  ))}
                </ul>
              </Callout>
            ) : null}
          </div>
        </SettingsRow>
      ) : null}
    </>
  );
}

/** What Bring them in would bring, what stays out, and why it was refused. */
function BringDetails({ report, error }: { report: OldFolderReport; error: Error | null }) {
  return (
    <div className="mt-3 flex flex-col gap-3 text-sm">
      {report.refusal ? (
        <Callout tone="error">
          <p className="break-words">{report.refusal}</p>
        </Callout>
      ) : null}
      {report.boards.map((board) => (
        <BoardPlan key={board.id} board={board} />
      ))}
      {report.movedAlready.length > 0 ? (
        <Hint>Already on a Cortex, so they stay out: {report.movedAlready.join(", ")}.</Hint>
      ) : null}
      {report.unreadable.length > 0 ? (
        <Callout tone="warning">
          <p>Couldn&apos;t be read, so they stay out:</p>
          <ul className="list-disc ps-5 text-xs">
            {report.unreadable.map((line) => (
              <li key={line} className="break-words">
                {line}
              </li>
            ))}
          </ul>
        </Callout>
      ) : null}
      <Leftovers machines={report.machines} worktrees={report.worktrees} />
      {error ? (
        <p role="alert" className="font-medium break-words text-destructive-foreground">
          {error.message}
        </p>
      ) : null}
    </div>
  );
}

const EVERY_BOARD = "*";

function ExportRow() {
  const boards = useBoards().data?.boards ?? [];
  const [chosen, setChosen] = useState(EVERY_BOARD);
  const items = [
    { value: EVERY_BOARD, label: "Every board", color: null },
    ...boards.map((b) => ({ value: b.id, label: b.archivedAt ? `${b.name} (archived)` : b.name, color: b.color })),
  ];
  const value = items.some((item) => item.value === chosen) ? chosen : EVERY_BOARD;
  const leftOut = value === EVERY_BOARD ? leftOutLine(boards) : null;
  return (
    <SettingsRow
      id="server.boards.export"
      title="Export"
      description={`A ${BOARD_FILE_EXTENSION} file for another Cortex. Anyone with it can read every task: keep it private.`}
      status={leftOut}
      control={
        <>
          <Select items={items} value={value} onValueChange={(next) => next && setChosen(next)}>
            <SelectTrigger size="sm" aria-label="Boards to export" className="max-w-56 min-w-36">
              <SelectValue />
            </SelectTrigger>
            <SelectPopup className="max-w-[min(20rem,calc(100vw-2rem))]">
              {items.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  <span className="flex min-w-0 items-center gap-2" title={item.label}>
                    {item.color === null ? null : <BoardDot color={item.color} />}
                    <span className="truncate">{item.label}</span>
                  </span>
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <Button
            size="sm"
            variant="outline"
            render={
              <a
                href={exportHref(value === EVERY_BOARD ? null : value)}
                download
                aria-label="Download the board file"
              />
            }
          >
            <DownloadIcon /> Download
          </Button>
        </>
      }
    />
  );
}

function ImportRow() {
  const importing = useImportBoardFile();
  const input = useRef<HTMLInputElement>(null);
  const abort = useRef<AbortController | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [file, setFile] = useState<{ name: string; size: number } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const start = (chosen: File) => {
    setFile({ name: chosen.name, size: chosen.size });
    importing.reset();
    const refused = fileProblem(chosen);
    setProblem(refused);
    if (refused) return;
    const controller = new AbortController();
    abort.current = controller;
    importing.mutate(
      { file: chosen, onProgress: setProgress, signal: controller.signal },
      { onSettled: () => setProgress(null) },
    );
  };
  const uploading = importing.isPending && progress !== null && progress < 1;
  return (
    <SettingsRow
      id="server.boards.import"
      title="Import a board file"
      description={`A ${BOARD_FILE_EXTENSION} file from another Cortex or the board server you ran before. Sail pauses on every board.`}
      control={
        <>
          <input
            ref={input}
            type="file"
            accept={BOARD_FILE_EXTENSION}
            className="hidden"
            onChange={(e) => {
              const chosen = e.target.files?.[0];
              e.target.value = "";
              if (chosen) start(chosen);
            }}
          />
          {importing.isPending ? (
            <Button size="sm" variant="outline" disabled={!uploading} onClick={() => abort.current?.abort()}>
              Cancel
            </Button>
          ) : (
            <Button size="sm" variant="outline" onClick={() => input.current?.click()}>
              <UploadIcon /> Import…
            </Button>
          )}
        </>
      }
    >
      {file && (importing.isPending || importing.error || importing.data || problem) ? (
        <div className="mt-3 flex flex-col gap-3 text-sm">
          <p className="flex items-center gap-2 text-xs text-muted-foreground">
            {importing.isPending ? <Spinner className="size-3" /> : null}
            <span className="break-all">
              {file.name} ({sizeLine(file.size)})
              {importing.isPending ? (uploading ? ": uploading" : ": building the boards") : ""}
            </span>
          </p>
          {uploading ? (
            <div
              role="progressbar"
              aria-label="Uploaded"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round((progress ?? 0) * 100)}
              className="h-1.5 overflow-hidden rounded-full bg-muted"
            >
              <div
                className="h-full rounded-full bg-primary transition-[width]"
                style={{ width: `${(progress ?? 0) * 100}%` }}
              />
            </div>
          ) : null}
          {(problem ?? importing.error) ? (
            <Callout tone="error">
              <p className="break-words">
                {problem ?? (importing.error?.name === "AbortError" ? "Cancelled." : importing.error?.message)}
              </p>
            </Callout>
          ) : null}
          {importing.data ? <Brought brought={importing.data} /> : null}
        </div>
      ) : null}
    </SettingsRow>
  );
}

/** For the server's owner: the old folder's boards, when this computer has one, and board files out and in. */
export function BoardFilesSection() {
  const manages = useBoards().data?.canManage === true;
  if (!manages) return null;
  return (
    <>
      <OldBoardsSection />
      <SettingsSection id="server.boards.files" title="Board files">
        <ExportRow />
        <ImportRow />
      </SettingsSection>
    </>
  );
}

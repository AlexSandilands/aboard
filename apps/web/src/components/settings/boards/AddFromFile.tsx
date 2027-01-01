import {
  BOARD_FILE_EXTENSION,
  fileBoardLine,
  fileProblem,
  pausesSail,
  readBoardFileHeader,
  sizeLine,
  type BoardFileHeader,
} from "@repo/contracts";
import { UploadIcon } from "lucide-react";
import { useRef, useState } from "react";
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
import { Spinner } from "~/components/ui/spinner";
import { shownFirst, useAddedBoards, type AddedFromFile } from "~/state/addedBoards";
import { useBackups } from "~/state/backups";
import { useBringingSail, useImportBoardFile } from "~/state/boardFiles";
import { useBoards } from "~/state/boards";
import { Callout } from "../fleet/parts";
import { backupsLeft } from "./boardFiles.logic";
import { BroughtList, ComingBoard, ComingBoards, SailWillPause } from "./boardsComing";
import type { SettingId } from "~/components/settings/shell/settingsIndex.logic";

/** A file as chosen: what it says is in it, or why it can't be added; neither while it is read. */
interface Chosen {
  file: File;
  header: BoardFileHeader | null;
  problem: string | null;
}

const toRead = (file: File) => ({
  size: file.size,
  read: async (start: number, end: number) => new Uint8Array(await file.slice(start, end).arrayBuffer()),
  text: (blocks: readonly Uint8Array[]) => new Blob([...blocks] as BlobPart[]).text(),
});

const boardsCount = (n: number) => (n === 1 ? "1 board" : `${n} boards`);

/** Chooses a board file, says what is in it before any of it is uploaded, and adds its boards. */
export function AddFromFile() {
  const input = useRef<HTMLInputElement>(null);
  const [chosen, setChosen] = useState<Chosen | null>(null);
  const added = useAddedBoards(shownFirst);
  const done = useAddedBoards((s) => s.done);
  const choose = async (file: File) => {
    const refused = fileProblem(file);
    setChosen({ file, header: null, problem: refused });
    if (refused) return;
    const read = await readBoardFileHeader(toRead(file)).then(
      (header) => ({ header, problem: null }),
      (error: unknown) => ({ header: null, problem: error instanceof Error ? error.message : "It can't be read." }),
    );
    // Closed, or another chosen, while it was read.
    setChosen((now) => (now?.file === file ? { file, ...read } : now));
  };
  const another = () => input.current?.click();
  return (
    <>
      <input
        ref={input}
        type="file"
        accept={BOARD_FILE_EXTENSION}
        className="hidden"
        aria-label="Board file"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) void choose(file);
        }}
      />
      <Button id={"server.boards.files" satisfies SettingId} size="xs" variant="outline" onClick={another}>
        <UploadIcon /> Add from a file…
      </Button>
      {/* The file first: another tab's result mustn't take the window of one that is being added. */}
      {chosen ? (
        <FileWindow chosen={chosen} onAnother={another} onClose={() => setChosen(null)} />
      ) : added ? (
        <AddedWindow key={added.id} added={added} onDone={() => done(added.id)} />
      ) : null}
    </>
  );
}

/** What came and what it left to do. Only Done closes it: nothing else has it, and its links lead away and back. */
function AddedWindow({ added: { fileName, brought, saved }, onDone }: { added: AddedFromFile; onDone: () => void }) {
  // Its link leads to Backups and back here: once a repository is connected there, nothing is left to do.
  const backups = backupsLeft(brought.backups, useBackups(brought.backups.length > 0).data);
  const colors = new Map(useBoards().data?.boards.map(({ id, color }) => [id, color]));
  return (
    <Dialog open>
      <DialogPopup showCloseButton={false} className="max-w-md">
        <DialogHeader>
          <DialogTitle>Added {boardsCount(brought.boards.length)}</DialogTitle>
          <DialogDescription className="wrap-anywhere">
            From {fileName}.{saved ? " This stays on the Boards page in this browser until you click Done." : null}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="flex flex-col gap-3 text-sm">
          {saved ? null : (
            <Callout tone="warning">
              <p>
                This browser couldn&apos;t save this list. Copy what you need from it before you click Done, reload or
                open another board: it can&apos;t be shown again.
              </p>
            </Callout>
          )}
          <BroughtList brought={{ ...brought, backups: [...backups] }} colors={colors} opens={saved} />
        </DialogPanel>
        <DialogFooter>
          <Button size="sm" onClick={onDone}>
            Done
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function FileWindow({
  chosen: { file, header, problem },
  onAnother,
  onClose,
}: {
  chosen: Chosen;
  onAnother: () => void;
  onClose: () => void;
}) {
  const adding = useImportBoardFile();
  const abort = useRef<AbortController | null>(null);
  const [progress, setProgress] = useState(0);
  /** The file the request was for: its answer isn't another's, chosen since. */
  const [sent, setSent] = useState<File | null>(null);
  const [cancelled, setCancelled] = useState(false);
  const busy = adding.isPending;
  const sail = useBringingSail(busy);
  const mine = sent === file;
  const uploading = busy && progress < 1;
  const failed = problem ?? (mine && !cancelled ? (adding.error?.message ?? null) : null);
  const count = header?.boards.length ?? 0;

  const add = () => {
    const controller = new AbortController();
    abort.current = controller;
    setSent(file);
    setCancelled(false);
    setProgress(0);
    // Added, what came has a window of its own.
    adding.mutate({ file, onProgress: setProgress, signal: controller.signal }, { onSuccess: onClose });
  };
  const cancel = () => {
    if (!busy) return onClose();
    setCancelled(true);
    abort.current?.abort();
  };

  return (
    // It stays open while it adds: closed, it would lose the answer.
    <Dialog open onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogPopup showCloseButton={false} className="max-w-md">
        <DialogHeader>
          <DialogTitle>{header ? `Add ${boardsCount(count)}` : "Add from a file"}</DialogTitle>
          <DialogDescription className="wrap-anywhere">
            {file.name}, {sizeLine(file.size)}.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="flex flex-col gap-3 text-sm">
          {header ? (
            <>
              <ComingBoards label="Boards in the file">
                {header.boards.map((board, i) => (
                  <ComingBoard
                    // oxlint-disable-next-line react/no-array-index-key -- a file can have two boards of one name, and its order is fixed
                    key={i}
                    name={board.name}
                    color={board.color}
                    archived={board.archived}
                    line={fileBoardLine(board)}
                  />
                ))}
              </ComingBoards>
              {pausesSail(sail, header.boards) ? <SailWillPause /> : null}
            </>
          ) : problem ? null : (
            <p className="flex items-center gap-2 text-xs text-muted-foreground">
              <Spinner className="size-3.5" /> Reading what&apos;s in it…
            </p>
          )}
          {busy ? <Adding uploading={uploading} progress={progress} /> : null}
          {mine && cancelled && !busy ? (
            <p role="status" className="text-xs text-muted-foreground">
              Cancelled. Nothing was added.
            </p>
          ) : null}
          {failed ? (
            <Callout tone="error">
              <p role="alert" className="wrap-anywhere">
                {failed}
              </p>
            </Callout>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <Button size="sm" variant="outline" disabled={busy && !uploading} onClick={cancel}>
            Cancel
          </Button>
          {failed ? (
            <Button size="sm" variant={problem ? "default" : "outline"} onClick={onAnother}>
              Choose another file…
            </Button>
          ) : null}
          {problem ? null : (
            <Button size="sm" disabled={!header || busy} onClick={add}>
              {busy ? "Adding…" : failed ? "Try again" : count > 1 ? `Add ${boardsCount(count)}` : "Add board"}
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function Adding({ uploading, progress }: { uploading: boolean; progress: number }) {
  if (!uploading) {
    return (
      <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
        <Spinner className="size-3.5" /> Building the boards…
      </p>
    );
  }
  const percent = Math.round(progress * 100);
  return (
    <div className="flex flex-col gap-1.5">
      <p className="flex justify-between text-xs text-muted-foreground tabular-nums">
        <span>Uploading…</span>
        <span>{percent}%</span>
      </p>
      <div
        role="progressbar"
        aria-label="Uploaded"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        className="h-1.5 overflow-hidden rounded-full bg-muted"
      >
        <div
          className="h-full rounded-full bg-primary transition-[width] motion-reduce:transition-none"
          style={{ width: `${percent}%` }}
        />
      </div>
    </div>
  );
}

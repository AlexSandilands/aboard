import type { Backups } from "@repo/contracts";
import { DownloadIcon } from "lucide-react";
import { useState } from "react";
import { ConfirmDialog } from "~/components/task/ConfirmDialog";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { MenuItem } from "~/components/ui/menu";
import { Spinner } from "~/components/ui/spinner";
import { toastManager } from "~/components/ui/toast";
import { useNow } from "~/hooks/useNow";
import { cn } from "~/lib/utils";
import { useBackups, useDisconnectBackup, useRunBackup } from "~/state/backups";
import { exportHref } from "~/state/boardFiles";
import { useBoards } from "~/state/boards";
import { useSessionInfo } from "~/state/queries";
import { leftOutLine } from "../boards/boardFiles.logic";
import { ListRow, ListRows } from "../shell/listRows";
import { SettingsNote, SettingsRow, SettingsSection } from "../shell/settingsLayout";
import { backupNow, bucketLeft, bucketProblem, onlyPlace, PUBLIC_REPOSITORY } from "./backups.logic";
import { ConnectBackupDialog } from "./ConnectBackupDialog";
import { FoundBoardsDialog } from "./FoundBoardsDialog";
import { RestoreDialog } from "./RestoreDialog";

type Open = "connect" | "replace" | "restore" | "found" | "found-connecting" | "disconnect";

/** Settings › Backups: one backup for all of Cortex, whether it works first (docs/features/backup.md#the-page). */
export function BackupsPage() {
  const backups = useBackups();
  const [open, setOpen] = useState<Open | null>(null);
  const close = () => setOpen(null);
  const disconnect = useDisconnectBackup();
  if (!backups.data) {
    return (
      <SettingsSection id="board.data.backup" title="Status">
        <SettingsNote>{backups.error ? backups.error.message : <Spinner />}</SettingsNote>
      </SettingsSection>
    );
  }
  const { repository } = backups.data;
  return (
    <>
      <Status backups={backups.data} onOpen={setOpen} />
      <WhereItGoes backups={backups.data} problem={disconnect.error?.message ?? null} onOpen={setOpen} />
      <RestoreAndDownload connected={repository !== null} onRestore={() => setOpen("restore")} />
      {open === "connect" || (open === "replace" && repository) ? (
        <ConnectBackupDialog
          replacing={open === "replace" ? repository!.name : null}
          onFound={() => setOpen("found-connecting")}
          onClose={close}
        />
      ) : null}
      {open === "restore" ? (
        <RestoreDialog starter={backups.data.starter} onFound={() => setOpen("found")} onClose={close} />
      ) : null}
      {open === "found" || open === "found-connecting" ? (
        <FoundBoardsDialog connecting={open === "found-connecting"} starter={backups.data.starter} onClose={close} />
      ) : null}
      <ConfirmDialog
        open={open === "disconnect"}
        onOpenChange={(next) => !next && close()}
        title="Disconnect GitHub?"
        description="Cortex stops backing up there and forgets its key. The backups already there stay."
        confirmLabel="Disconnect"
        onConfirm={() => disconnect.mutateAsync()}
      />
    </>
  );
}

function Status({ backups, onOpen }: { backups: Backups; onOpen: (what: Open) => void }) {
  const run = useRunBackup();
  const session = useSessionInfo().data;
  const now = useNow(30_000);
  const { tone, title, line, notes, action } = backupNow(backups, { place: onlyPlace(session), now });
  const running = run.isPending || backups.status.running;
  const problem = run.error?.message;
  return (
    <SettingsSection id="board.data.backup" title="Status">
      <SettingsRow
        title={
          <span className="flex items-center gap-2">
            <span
              aria-hidden
              className={cn(
                "size-2 shrink-0 rounded-full",
                tone === "success" ? "bg-success" : tone === "warning" ? "bg-warning" : "bg-muted-foreground/40",
              )}
            />
            {title}
          </span>
        }
        description={line}
        status={
          notes.length > 0 || problem ? (
            <span className="flex flex-col gap-1 break-words text-warning-foreground">
              {[...notes, ...(problem ? [problem] : [])].map((note) => (
                <span key={note}>{note}</span>
              ))}
            </span>
          ) : null
        }
        control={
          action === "run" ? (
            <Button size="sm" variant="outline" disabled={running} onClick={() => run.mutate(null)}>
              {running ? "Backing up…" : "Back up now"}
            </Button>
          ) : action === "confirm" ? (
            <>
              <Button size="sm" variant="outline" disabled={running} onClick={() => onOpen("connect")}>
                Connect another…
              </Button>
              <Button size="sm" disabled={running} onClick={() => run.mutate(backups.repository!.held)}>
                {running ? "Backing up…" : "Back up anyway"}
              </Button>
            </>
          ) : action === "replace" ? (
            <Button size="sm" onClick={() => onOpen("replace")}>
              Replace the key…
            </Button>
          ) : action === "connect" ? (
            <Button size="sm" onClick={() => onOpen("connect")}>
              Connect GitHub…
            </Button>
          ) : null
        }
      />
    </SettingsSection>
  );
}

function WhereItGoes({
  backups: { bucket, repository },
  problem,
  onOpen,
}: {
  backups: Backups;
  /** Why disconnecting failed. */
  problem: string | null;
  onOpen: (what: Open) => void;
}) {
  // On the owner's computer nothing sets a bucket, so it isn't named as something missing.
  const hosted = (useSessionInfo().data?.signIn ?? "local") !== "local";
  const bucketError = bucket && bucketProblem(bucket);
  // While that holds the backup up, the status says it, with what to do.
  const isOpen = repository?.public && !repository.held;
  return (
    <SettingsSection title="Where it goes">
      {bucket || hosted ? (
        <SettingsRow
          id="board.data.backup-bucket"
          title="Storage bucket"
          description={
            bucket ? (
              <>
                <span className="font-mono">{bucket.name}</span>, set where Cortex is hosted. Brings a lost server back
                by itself.
              </>
            ) : (
              "None. It is set where Cortex is hosted, and brings a lost server back by itself."
            )
          }
          status={
            bucketError ? (
              <span className="break-words text-warning-foreground">{bucketError}</span>
            ) : (
              bucket && bucketLeft(bucket)
            )
          }
        />
      ) : null}
      {repository ? (
        <div id="board.data.backup-github" className="scroll-mt-4">
          <ListRows label="Repositories">
            <ListRow
              title="GitHub"
              line={
                <a
                  className="underline underline-offset-2 hover:text-foreground"
                  href={repository.url}
                  target="_blank"
                  rel="noreferrer"
                >
                  {repository.name}
                </a>
              }
              note={
                isOpen || problem ? (
                  <div className="mt-2 flex flex-col gap-2">
                    {isOpen ? (
                      <Alert variant="warning">
                        <AlertDescription>{PUBLIC_REPOSITORY}</AlertDescription>
                      </Alert>
                    ) : null}
                    {problem ? (
                      <Alert variant="error">
                        <AlertDescription className="break-words">{problem}</AlertDescription>
                      </Alert>
                    ) : null}
                  </div>
                ) : null
              }
              menu={
                <>
                  <MenuItem onClick={() => onOpen("replace")}>Replace the key…</MenuItem>
                  <MenuItem variant="destructive" onClick={() => onOpen("disconnect")}>
                    Disconnect…
                  </MenuItem>
                </>
              }
            />
          </ListRows>
        </div>
      ) : (
        <SettingsRow
          id="board.data.backup-github"
          title="GitHub"
          description="A private repository of yours. You can go back to any earlier day."
          // Without a bucket either, the status above has the button.
          control={
            bucket ? (
              <Button size="sm" variant="outline" onClick={() => onOpen("connect")}>
                Connect…
              </Button>
            ) : null
          }
        />
      )}
    </SettingsSection>
  );
}

function RestoreAndDownload({ connected, onRestore }: { connected: boolean; onRestore: () => void }) {
  const boards = useBoards().data;
  return (
    <SettingsSection title="Restore and download">
      <SettingsRow
        id="board.data.backup-restore"
        title="Restore"
        description={
          connected
            ? "A few tasks, or a whole board, from any earlier backup."
            : "Connect GitHub first: that's where earlier versions are kept."
        }
        control={
          <Button size="sm" variant="outline" disabled={!connected} onClick={onRestore}>
            Restore…
          </Button>
        }
      />
      <SettingsRow
        id="board.data.download-all"
        title="Download everything"
        description="Every board in one file, to keep yourself. Anyone with it can read every task."
        status={boards ? leftOutLine(boards.boards) : null}
        control={
          <Button
            size="sm"
            variant="outline"
            render={
              <a
                href={exportHref(null)}
                download
                aria-label="Download every board as a file"
                onClick={() => toastManager.add({ type: "success", title: "Your boards are downloading" })}
              />
            }
          >
            <DownloadIcon /> Download
          </Button>
        }
      />
    </SettingsSection>
  );
}

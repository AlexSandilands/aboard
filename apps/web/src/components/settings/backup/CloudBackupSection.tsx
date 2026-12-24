import type { AppSettings, BackupStatus, CloudBackups } from "@repo/contracts";
import { CLOUD_BACKUPS_PATH } from "@repo/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { DownloadIcon } from "lucide-react";
import { useState } from "react";
import { ConfirmDialog } from "~/components/task/ConfirmDialog";
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { api } from "~/lib/api";
import { formatRelativeTimeLabel } from "~/lib/timestampFormat";
import { exportHref } from "~/state/boardFiles";
import { useBoards } from "~/state/boards";
import { useUpdateSettings } from "~/state/mutations";
import { queryKeys, useBackupStatus, useCloudBackups } from "~/state/queries";
import { BackupIntervalRow, RestoreRows, useRunBackup } from "./backupRows";
import { leftOutLine } from "../boards/boardFiles.logic";
import { BlurInput } from "../shell/BlurInput";
import { backupProblem, bucketLines, hasBackup, PUBLIC_REPOSITORY } from "./cloudBackup.logic";
import { CloudBackupDialog, Verdict } from "./CloudBackupDialog";
import { SettingsNote, SettingsRow, SettingsSection } from "../shell/settingsLayout";

/** The server's backups: its bucket, set up by its host, and a GitHub repository of the owner's. */
export function CloudBackupSection({ settings }: { settings: AppSettings }) {
  const backups = useCloudBackups();
  return (
    <SettingsSection id="board.data.backup" title="Backup">
      {backups.data ? (
        <CloudBackupRows settings={settings} backups={backups.data} />
      ) : (
        <SettingsNote>{backups.error ? backups.error.message : <Spinner />}</SettingsNote>
      )}
      <DownloadEverythingRow />
    </SettingsSection>
  );
}

/** Every board in one file, which any Cortex takes (Add from a file, on the Boards page). For whoever manages them. */
function DownloadEverythingRow() {
  const boards = useBoards().data;
  if (!boards?.canManage) return null;
  return (
    <SettingsRow
      id="board.data.download-all"
      title="Download everything"
      description="Every board in one file, to keep yourself. Anyone with it can read every task."
      status={leftOutLine(boards.boards)}
      control={
        <Button
          size="sm"
          variant="outline"
          render={<a href={exportHref(null)} download aria-label="Download every board as a file" />}
        >
          <DownloadIcon /> Download
        </Button>
      }
    />
  );
}

function CloudBackupRows({ settings, backups }: { settings: AppSettings; backups: CloudBackups }) {
  const queryClient = useQueryClient();
  const updateSettings = useUpdateSettings();
  const status = useBackupStatus();
  const run = useRunBackup();
  /** The dialog, for a new repository or for a new key to the one connected. */
  const [setup, setSetup] = useState<"connect" | "replace" | null>(null);
  const [disconnecting, setDisconnecting] = useState(false);
  const { bucket, repository } = backups;
  const disconnect = useMutation({
    mutationFn: () => api(CLOUD_BACKUPS_PATH, { method: "DELETE" }),
    onSettled: () => {
      for (const queryKey of [queryKeys.cloudBackups, queryKeys.backupStatus, queryKeys.settings]) {
        void queryClient.invalidateQueries({ queryKey });
      }
    },
  });
  const running = run.isPending || (status.data?.running ?? false);

  return (
    <>
      {hasBackup(backups) ? null : (
        <SettingsRow
          id="board.data.backup-none"
          title={<span className="text-warning-foreground">This board has no backup</span>}
          description="It is only on the server's disk."
        />
      )}
      <SettingsRow
        id="board.data.backup-bucket"
        title="Bucket"
        description={
          bucket ? (
            <>
              Copied to <span className="font-mono">{bucket.name}</span> as it changes.
            </>
          ) : (
            "Set where the server is hosted."
          )
        }
        status={
          bucket ? (
            <span className="flex flex-col gap-1">
              {bucketLines(bucket).map((line) => (
                <span key={line.text} className="flex flex-col">
                  <span>{line.text}</span>
                  {line.error ? <span className="break-words text-destructive-foreground">{line.error}</span> : null}
                </span>
              ))}
            </span>
          ) : null
        }
      />
      <SettingsRow
        id="board.data.backup-github"
        title="GitHub"
        description={
          repository ? (
            <>
              To{" "}
              <a
                className="break-all underline underline-offset-2 hover:text-foreground"
                href={repository.url}
                target="_blank"
                rel="noreferrer"
              >
                {repository.name}
              </a>
            </>
          ) : (
            "A private repository of yours, with a history to restore from."
          )
        }
        control={
          repository ? (
            <>
              <Button size="sm" variant="outline" onClick={() => setSetup("replace")}>
                Replace key…
              </Button>
              <Button size="sm" variant="outline" onClick={() => setDisconnecting(true)}>
                Disconnect…
              </Button>
            </>
          ) : (
            <Button size="sm" onClick={() => setSetup("connect")}>
              Connect…
            </Button>
          )
        }
      >
        {(repository && (!repository.keyReadable || repository.public)) || disconnect.error ? (
          <div className="mt-3 flex flex-col gap-2">
            {repository && !repository.keyReadable ? (
              <Verdict
                tone="error"
                message="The key can't be read any more, because the server's cookie secret changed. Replace the key to go on backing up."
              />
            ) : null}
            {repository?.public ? <Verdict tone="warning" message={PUBLIC_REPOSITORY} /> : null}
            {disconnect.error ? <Verdict tone="error" message={disconnect.error.message} /> : null}
          </div>
        ) : null}
      </SettingsRow>
      {repository ? (
        <>
          <SettingsRow
            id="board.data.backup-last"
            title="Last backup"
            description={<LastBackup status={status.data} />}
            control={
              <Button size="sm" variant="outline" disabled={running} onClick={() => run.mutate()}>
                {running ? "Backing up…" : "Back up now"}
              </Button>
            }
          >
            {run.error ? <p className="mt-2 text-xs text-destructive-foreground">{run.error.message}</p> : null}
          </SettingsRow>
          <BackupIntervalRow settings={settings} />
          <SettingsRow
            id="board.data.machine-name"
            title="Folder in the repository"
            description="Where this board's backups are, so several boards can share one repository."
            info="Renaming moves the folder on the next backup; a name another board already has is refused."
            control={
              <BlurInput
                aria-label="Folder in the repository"
                size="sm"
                className="sm:w-64"
                value={settings.machineName}
                onSave={(next) => {
                  if (next.trim()) updateSettings.mutate({ machineName: next.trim() });
                }}
              />
            }
          />
          <RestoreRows disabled={false} />
        </>
      ) : null}
      {setup ? (
        <CloudBackupDialog
          replacing={setup === "replace" ? (repository?.name ?? null) : null}
          suggested={backups.otherBoardsRepository}
          onClose={() => setSetup(null)}
        />
      ) : null}
      <ConfirmDialog
        open={disconnecting}
        onOpenChange={setDisconnecting}
        title="Disconnect the repository?"
        description={`The board stops backing up to ${repository?.name ?? "GitHub"} and forgets its key. The backups there stay. Delete the key on GitHub too, under the repository's deploy keys.`}
        confirmLabel="Disconnect"
        onConfirm={() => disconnect.mutate()}
      />
    </>
  );
}

function LastBackup({ status }: { status: BackupStatus | undefined }) {
  if (!status) return null;
  const good = status.lastSuccessAt ? formatRelativeTimeLabel(status.lastSuccessAt) : null;
  if (!status.lastRunAt) return "Not backed up since the server started.";
  if (!status.lastError) return `Backed up ${good ?? formatRelativeTimeLabel(status.lastRunAt)}.`;
  return (
    <span className="flex flex-col gap-1">
      <span>
        Failed {formatRelativeTimeLabel(status.lastRunAt)} · {good ? `last good one ${good}` : "no good one yet"}
      </span>
      <span className="break-words text-destructive-foreground">{backupProblem(status.lastError)}</span>
    </span>
  );
}

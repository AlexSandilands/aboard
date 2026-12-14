import type { AppSettings, BackupStatus } from "@repo/contracts";
import { useState } from "react";
import { withTrailingSeparator } from "~/components/command/palette.logic";
import { ConfirmDialog } from "~/components/task/ConfirmDialog";
import { Button } from "~/components/ui/button";
import { Switch } from "~/components/ui/switch";
import { formatRelativeTimeLabel } from "~/lib/timestampFormat";
import { useUpdateSettings } from "~/state/mutations";
import { useBackupStatus } from "~/state/queries";
import { BackupIntervalRow, RestoreRows, useRunBackup } from "./backupRows";
import { BackupSetupDialog } from "./BackupSetupDialog";
import { backupState, canResetBackup, CLEAR_BACKUP_FOLDER, RESET_BACKUP_SETTINGS } from "./backupSetup.logic";
import { BlurInput } from "./BlurInput";
import { FolderPicker } from "./FolderPicker";
import { SettingsRow, SettingsSection } from "./settingsLayout";

/** Scheduled backup of the board to a git repo: where, how often, and how the last run went. */
export function BackupSection({ settings }: { settings: AppSettings }) {
  const updateSettings = useUpdateSettings();
  const status = useBackupStatus();
  const [browsing, setBrowsing] = useState(false);
  const [confirming, setConfirming] = useState<"clear" | "reset" | null>(null);
  const [setup, setSetup] = useState<"folder" | "github" | null>(null);
  const state = backupState(settings);
  const run = useRunBackup();
  return (
    <SettingsSection id="board.data.backup" title="Backup">
      {state === "unconfigured" ? (
        <SettingsRow
          id="board.data.backup-setup"
          title="Set up backup"
          description="Pick a folder, connect a private GitHub repo and take the first backup."
          control={
            <Button size="sm" onClick={() => setSetup("folder")}>
              Set up backup
            </Button>
          }
        />
      ) : null}
      {state === "local_only" ? (
        <SettingsRow
          id="board.data.backup-local-only"
          title={<span className="text-warning-foreground">Local only: commits aren't pushed</span>}
          description="Backups stay in the folder below and nowhere else, so a lost disk loses them too."
          control={
            <Button size="sm" variant="outline" onClick={() => setSetup("github")}>
              Connect GitHub
            </Button>
          }
        />
      ) : null}
      {setup ? <BackupSetupDialog open startAt={setup} onOpenChange={(open) => !open && setSetup(null)} /> : null}
      <SettingsRow
        id="board.data.backup-enabled"
        title="Back up to git"
        description="Writes the board as JSON into a git repo and commits when it changes."
        info="Restore below, or from the command line with pnpm backup import."
        control={
          <Switch
            aria-label="Back up to git"
            checked={settings.backupEnabled}
            disabled={!settings.backupDir}
            onCheckedChange={(checked) => updateSettings.mutate({ backupEnabled: checked })}
          />
        }
      />
      <SettingsRow
        id="board.data.backup-folder"
        title="Folder"
        description={
          settings.backupDir ? (
            <span className="break-all font-mono">{settings.backupDir}</span>
          ) : (
            "An empty folder or an existing backup clone."
          )
        }
        control={
          browsing ? null : (
            <div className="flex gap-2">
              <Button size="sm" variant="outline" onClick={() => setBrowsing(true)}>
                {settings.backupDir ? "Change" : "Choose"}
              </Button>
              {settings.backupDir ? (
                <Button size="sm" variant="outline" onClick={() => setConfirming("clear")}>
                  Clear
                </Button>
              ) : null}
            </div>
          )
        }
      >
        {browsing ? (
          <FolderPicker
            initialPath={settings.backupDir ? withTrailingSeparator(settings.backupDir) : "~/"}
            pending={updateSettings.isPending}
            onCancel={() => setBrowsing(false)}
            onPick={(path) => updateSettings.mutate({ backupDir: path }, { onSuccess: () => setBrowsing(false) })}
          />
        ) : null}
      </SettingsRow>
      <SettingsRow
        id="board.data.backup-remote"
        title="Remote"
        description="Optional. Use a private repo."
        info="Task text stays in its history for good. Pushes use git's own sign-in. An empty folder becomes a clone of the remote."
        control={
          <BlurInput
            aria-label="Backup remote"
            size="sm"
            className="sm:w-64"
            placeholder="https://github.com/org/board-backup.git"
            value={settings.backupRemote ?? ""}
            onSave={(next) => updateSettings.mutate({ backupRemote: next.trim() || null })}
          />
        }
      />
      <SettingsRow
        id="board.data.machine-name"
        title="Machine name"
        description="This machine's folder in the backup repo, so several machines can share one repo."
        info="Leave it blank to use the host name. Renaming moves the folder on the next backup; a name another machine already has is refused."
        control={
          <BlurInput
            aria-label="Machine name"
            size="sm"
            className="sm:w-64"
            // Blank while it follows the host name, which shows as the placeholder.
            placeholder={settings.machineName}
            value={settings.machineNameIsDefault ? "" : settings.machineName}
            onSave={(next) => updateSettings.mutate({ machineName: next.trim() || null })}
          />
        }
      />
      <BackupIntervalRow settings={settings} />
      <SettingsRow
        id="board.data.backup-last"
        title="Last backup"
        // The last run belongs to a folder that is no longer set, and its error would linger after a clear.
        description={
          settings.backupDir ? (
            <BackupStatusLine status={status.data} remote={settings.backupRemote} />
          ) : (
            "No backup folder is set."
          )
        }
        control={
          <Button
            size="sm"
            variant="outline"
            disabled={!settings.backupDir || run.isPending || status.data?.running}
            onClick={() => run.mutate()}
          >
            {run.isPending || status.data?.running ? "Backing up…" : "Back up now"}
          </Button>
        }
      >
        {run.error ? <p className="mt-2 text-xs text-destructive-foreground">{run.error.message}</p> : null}
      </SettingsRow>
      <RestoreRows disabled={!settings.backupDir} />
      {canResetBackup(settings) ? (
        <SettingsRow
          id="board.data.backup-reset"
          title="Reset backup settings"
          description="Forget the folder, remote and machine name and turn backup off, so Set up backup starts over."
          control={
            <Button size="sm" variant="outline" onClick={() => setConfirming("reset")}>
              Reset…
            </Button>
          }
        />
      ) : null}
      <ConfirmDialog
        open={confirming === "clear"}
        onOpenChange={(open) => !open && setConfirming(null)}
        title="Clear the backup folder?"
        description="Backup turns off and the board stops using this folder. The folder, its backups and the remote stay where they are; nothing is deleted. The remote and machine name are kept."
        confirmLabel="Clear folder"
        onConfirm={() => updateSettings.mutate(CLEAR_BACKUP_FOLDER)}
      />
      <ConfirmDialog
        open={confirming === "reset"}
        onOpenChange={(open) => !open && setConfirming(null)}
        title="Reset backup settings?"
        description="Backup turns off and the board forgets the folder, remote and machine name (the host name is used again). The folder, its backups and the remote stay where they are; nothing is deleted. You can run Set up backup again afterwards."
        confirmLabel="Reset"
        onConfirm={() => updateSettings.mutate(RESET_BACKUP_SETTINGS)}
      />
    </SettingsSection>
  );
}

function BackupStatusLine({ status, remote }: { status: BackupStatus | undefined; remote: string | null }) {
  if (!status?.lastRunAt) return "Not backed up since the server started.";
  const parts = [
    `Ran ${formatRelativeTimeLabel(status.lastRunAt)}`,
    status.lastCommit && status.lastCommitAt
      ? `committed ${status.lastCommit} ${formatRelativeTimeLabel(status.lastCommitAt)}`
      : null,
    pushPart(status, remote),
  ].filter(Boolean);
  return (
    <span className="flex flex-col gap-1">
      <span>{parts.join(" · ")}</span>
      {status.lastError ? <span className="break-words text-destructive-foreground">{status.lastError}</span> : null}
    </span>
  );
}

/** Where the last push stands: "pushed 5 min ago", "not pushed yet", or "not pushed: local only" without a remote. */
function pushPart(status: BackupStatus, remote: string | null): string {
  if (!remote) return "not pushed: local only";
  return status.lastPushAt
    ? `pushed ${formatRelativeTimeLabel(status.lastPushAt)}`
    : "not pushed since the server started";
}

import type { AppSettings, BackupStatus } from "@repo/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "~/components/ui/select";
import { api } from "~/lib/api";
import { useUpdateSettings } from "~/state/mutations";
import { queryKeys } from "~/state/queries";
import { MoveTasksDialog } from "../projects/MoveTasksDialog";
import { RestoreDialog } from "./RestoreDialog";
import { SettingsRow } from "../shell/settingsLayout";

// Rows of the server's backup (CloudBackupSection): how often it runs, and restoring from it.

const INTERVALS = [
  { value: 15, label: "15 minutes" },
  { value: 60, label: "Hour" },
  { value: 240, label: "4 hours" },
  { value: 1440, label: "Day" },
] as const;

/** Back up now. */
export function useRunBackup() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api<BackupStatus>("/api/backup/run", { method: "POST", body: {} }),
    onSuccess: (next) => {
      queryClient.setQueryData(queryKeys.backupStatus, next);
      // The first run pins a default machine name, so the settings reply cached before it is stale.
      void queryClient.invalidateQueries({ queryKey: queryKeys.settings });
    },
  });
}

/** How often the board is backed up. */
export function BackupIntervalRow({ settings }: { settings: AppSettings }) {
  const updateSettings = useUpdateSettings();
  const intervals = INTERVALS.some((i) => i.value === settings.backupIntervalMinutes)
    ? INTERVALS
    : [...INTERVALS, { value: settings.backupIntervalMinutes, label: `${settings.backupIntervalMinutes} minutes` }];

  return (
    <SettingsRow
      id="board.data.backup-interval"
      title="Every"
      description="How often to check for changes."
      control={
        <Select
          items={intervals.map((i) => ({ value: String(i.value), label: i.label }))}
          value={String(settings.backupIntervalMinutes)}
          onValueChange={(value) => {
            if (value) updateSettings.mutate({ backupIntervalMinutes: Number(value) });
          }}
        >
          <SelectTrigger size="sm" className="sm:w-40">
            <SelectValue />
          </SelectTrigger>
          <SelectPopup>
            {intervals.map((interval) => (
              <SelectItem key={interval.value} value={String(interval.value)}>
                {interval.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

/** Putting tasks or the board back, and taking tasks over from another machine in the same repo. */
export function RestoreRows({ disabled }: { disabled: boolean }) {
  const [restoring, setRestoring] = useState(false);
  const [moving, setMoving] = useState(false);
  return (
    <>
      <SettingsRow
        id="board.data.backup-restore"
        title="Restore"
        description="Bring back tasks, or the whole board, from any backup commit."
        info="Reads the commit beside the backup clone, which stays as it is. Replacing the whole board keeps a copy of it first."
        control={
          <Button size="sm" variant="outline" disabled={disabled} onClick={() => setRestoring(true)}>
            Restore…
          </Button>
        }
      />
      <RestoreDialog open={restoring} onClose={() => setRestoring(false)} />
      <SettingsRow
        id="board.data.backup-move-tasks"
        title="Tasks from another machine"
        description="Move or copy tasks from another machine that backs up to the same repo."
        info="Reads that machine's latest pushed backup. A moved task is archived there at its next backup run."
        control={
          <Button size="sm" variant="outline" disabled={disabled} onClick={() => setMoving(true)}>
            Move tasks…
          </Button>
        }
      />
      {moving ? <MoveTasksDialog open onClose={() => setMoving(false)} /> : null}
    </>
  );
}

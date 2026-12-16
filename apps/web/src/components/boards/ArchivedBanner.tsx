import { ArchiveIcon } from "lucide-react";
import { useState } from "react";
import { useOpenSettings } from "~/components/settings/settingsNavigation";
import { ConfirmDialog } from "~/components/task/ConfirmDialog";
import { Button } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import { useBoards, useRestoreBoard } from "~/state/boards";
import { useConnection, useOffline } from "~/state/connection";
import { useCurrentMigration } from "~/state/migration";
import { movedHref, movedLine, movedRestoreWarning } from "./boards.logic";

/** Says that the open board is archived, or where it moved, over the board and in the Settings window. */
export function ArchivedBanner() {
  const archived = useConnection((s) => s.archived);
  const offline = useOffline();
  const list = useBoards().data;
  const restore = useRestoreBoard();
  const openSettings = useOpenSettings();
  const [confirming, setConfirming] = useState(false);
  // A board moving as part of a migration is followed on the migration's screen.
  const migration = useCurrentMigration(archived && list?.canManage === true).data;
  if (!archived || !list) return null;
  const moved = list.boards.find(({ id }) => id === list.current)?.moved ?? null;
  const href = moved ? movedHref(moved.to) : null;
  const turnBackOn = () =>
    restore.mutate(list.current, {
      onError: (error) =>
        toastManager.add({ type: "error", title: "Couldn't restore the board", description: error.message }),
    });
  return (
    <div
      role="status"
      className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1.5 border-b border-border bg-muted px-3 py-2 text-sm sm:px-4"
    >
      <ArchiveIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      {moved ? (
        <p className="min-w-0 flex-1 basis-56 break-words">
          <span className="font-medium">
            {moved.state === "moving" ? "This board is moving." : "This board moved."}
          </span>{" "}
          {movedLine(moved)}
        </p>
      ) : (
        <p className="min-w-0 flex-1 basis-56">
          <span className="font-medium">This board is archived.</span> You can read it, but nothing runs on it and
          nothing can be changed.
        </p>
      )}
      {href && moved?.state === "moved" ? (
        <Button size="xs" render={<a href={href} target="_blank" rel="noreferrer" aria-label="Open the board there" />}>
          Open the board there
        </Button>
      ) : null}
      {list.canManage && moved?.state === "moving" ? (
        <Button
          size="xs"
          onClick={() => openSettings(migration ? "integrations.boards.migrate" : "integrations.boards.move")}
        >
          Follow the move
        </Button>
      ) : null}
      {list.canManage ? (
        <Button
          size="xs"
          variant="outline"
          disabled={restore.isPending || offline}
          onClick={() => (moved ? setConfirming(true) : turnBackOn())}
        >
          {moved ? "Turn back on…" : "Restore"}
        </Button>
      ) : null}
      {moved ? (
        <ConfirmDialog
          open={confirming}
          onOpenChange={setConfirming}
          title="Turn this copy back on?"
          description={movedRestoreWarning(moved)}
          confirmLabel="Turn it back on"
          onConfirm={turnBackOn}
        />
      ) : null}
    </div>
  );
}

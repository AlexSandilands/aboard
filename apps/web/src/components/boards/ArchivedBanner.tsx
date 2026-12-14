import { ArchiveIcon } from "lucide-react";
import { Button } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import { useBoards, useRestoreBoard } from "~/state/boards";
import { useConnection, useOffline } from "~/state/connection";

/** Says that the open board is archived, over the board and in the Settings window. Nothing on any other. */
export function ArchivedBanner() {
  const archived = useConnection((s) => s.archived);
  const offline = useOffline();
  const list = useBoards().data;
  const restore = useRestoreBoard();
  if (!archived || !list) return null;
  return (
    <div
      role="status"
      className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1.5 border-b border-border bg-muted px-3 py-2 text-sm sm:px-4"
    >
      <ArchiveIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <p className="min-w-0 flex-1 basis-56">
        <span className="font-medium">This board is archived.</span> You can read it, but nothing runs on it and nothing
        can be changed.
      </p>
      {list.canManage ? (
        <Button
          size="xs"
          variant="outline"
          disabled={restore.isPending || offline}
          onClick={() =>
            restore.mutate(list.current, {
              onError: (error) =>
                toastManager.add({ type: "error", title: "Couldn't restore the board", description: error.message }),
            })
          }
        >
          Restore
        </Button>
      ) : null}
    </div>
  );
}

import { ArchiveIcon } from "lucide-react";
import { useState } from "react";
import { FollowMovedServerButton } from "~/components/desktop/FollowMovedServerButton";
import { backHereHint, followAddress } from "~/components/desktop/serverSwitch.logic";
import { useServerChoice } from "~/components/desktop/useServerSwitch";
import { BANNER_ROOM } from "~/components/layout/OfflineBanner";
import { ConfirmDialog } from "~/components/task/ConfirmDialog";
import { Button } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import { cn } from "~/lib/utils";
import { useBoards, useRestoreBoard } from "~/state/boards";
import { useConnection, useOffline } from "~/state/connection";
import { movedHref, movedLine, movedRestoreWarning } from "./boards.logic";

/** The banner's words with the new address in them a link, which opens in the browser from the desktop app too. */
function LinkedLine({ line, href }: { line: string; href: string }) {
  const at = line.indexOf(href);
  return (
    <>
      {line.slice(0, at)}
      <a
        href={href}
        target="_blank"
        rel="noreferrer"
        className="rounded-sm underline underline-offset-2 outline-none [overflow-wrap:anywhere] hover:text-primary focus-visible:ring-2 focus-visible:ring-ring"
      >
        {href}
      </a>
      {line.slice(at + href.length)}
    </>
  );
}

/** Says that the open board is archived, or where it moved, over the board and in the Settings window. */
export function ArchivedBanner() {
  const archived = useConnection((s) => s.archived);
  const offline = useOffline();
  const list = useBoards().data;
  const restore = useRestoreBoard();
  const [confirming, setConfirming] = useState(false);
  const choice = useServerChoice();
  if (!archived || !list) return null;
  const moved = list.boards.find(({ id }) => id === list.current)?.moved ?? null;
  const href = moved ? movedHref(moved.to) : null;
  const followTo = followAddress(list, moved, choice);
  const backHere = backHereHint(moved, choice);
  const turnBackOn = () =>
    restore.mutateAsync(list.current, {
      onError: (error) =>
        toastManager.add({ type: "error", title: "Couldn't restore the board", description: error.message }),
    });
  return (
    <div
      role="status"
      className={cn(
        "flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1.5 border-b border-border bg-muted py-2 text-sm",
        BANNER_ROOM,
      )}
    >
      <ArchiveIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      {moved ? (
        <p className="min-w-0 flex-1 basis-56 break-words">
          <span className="font-medium">
            {moved.state === "moving" ? "This board is moving." : "This board moved."}
          </span>{" "}
          {href && moved.state === "moved" ? <LinkedLine line={movedLine(moved)} href={href} /> : movedLine(moved)}
          {backHere ? ` ${backHere}` : null}
        </p>
      ) : (
        <p className="min-w-0 flex-1 basis-56">
          <span className="font-medium">This board is archived.</span>
        </p>
      )}
      {followTo ? (
        <FollowMovedServerButton address={followTo} />
      ) : href && moved?.state === "moved" ? (
        <Button size="xs" render={<a href={href} target="_blank" rel="noreferrer" aria-label="Open the board there" />}>
          Open the board there
        </Button>
      ) : null}
      {list.canManage && moved?.state !== "moving" ? (
        <Button
          size="xs"
          variant="outline"
          busy={restore.isPending}
          disabled={offline}
          onClick={() => (moved ? setConfirming(true) : void turnBackOn().catch(() => {}))}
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

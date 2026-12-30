import type { NotifiedTask } from "@repo/contracts";
import { useState } from "react";
import { useOpenTask } from "~/components/board/boardNavigation";
import { useOpenSettings } from "~/components/settings/shell/settingsNavigation";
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
import { useBoard } from "~/state/queries";
import { useDialogs } from "~/state/ui";
import { approvedRows } from "./notifications.logic";

/**
 * Every task an agent approved with one yes of the owner's (ADR 0056), which its notification has no room for, each with
 * how to stop it as it is now (useDialogs().openApprovedTasks).
 */
export function ApprovedTasksDialog() {
  const asked = useDialogs((s) => s.approvedTasks);
  const close = useDialogs((s) => s.closeApprovedTasks);
  const board = useBoard().data;
  const openTask = useOpenTask();
  const openSettings = useOpenSettings();
  // Kept while the window animates out.
  const [shown, setShown] = useState<NotifiedTask[]>([]);
  if (asked && asked !== shown) setShown(asked);
  const rows = board ? approvedRows(shown, board.tasks) : [];

  return (
    <Dialog open={asked !== null && board !== undefined} onOpenChange={(next) => !next && close()}>
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{shown.length} tasks approved with your yes</DialogTitle>
          <DialogDescription>
            An agent told the board you said yes to these. If you didn&apos;t, stop each one as it says here.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <ul className="flex flex-col divide-y divide-border/50 rounded-xl border border-border/60 bg-card-faint-40">
            {rows.map((row) => (
              <li key={row.id} className="flex min-w-0 items-start gap-2 px-3 py-2 text-sm">
                <span className="shrink-0 font-mono text-xs leading-5 text-muted-foreground tabular-nums">
                  {row.label}
                </span>
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <button
                    type="button"
                    title="Open the task"
                    className="min-w-0 cursor-pointer self-start rounded-sm text-left leading-5 outline-none wrap-anywhere hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => {
                      close();
                      void openTask(row.id);
                    }}
                  >
                    {row.title}
                  </button>
                  <p className="text-xs text-muted-foreground">{row.advice}</p>
                </div>
              </li>
            ))}
          </ul>
        </DialogPanel>
        <DialogFooter>
          <Button
            variant="ghost"
            title="Where you let a machine's agents pass on your yes, or stop them"
            onClick={() => {
              close();
              openSettings("server.fleet");
            }}
          >
            Machine settings
          </Button>
          <Button variant="outline" onClick={close}>
            Close
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

import { taskLabel } from "@repo/contracts";
import type { TaskResolution, TaskSummary } from "@repo/contracts";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { useBulkActions } from "~/components/board/bulkActions";
import { useResolveTask } from "~/state/mutations";
import { useBoard } from "~/state/queries";
import { useDialogs } from "~/state/ui";
import { closeCandidates, closeDialogTitle, epicOpenTasks } from "./resolution.logic";

export type PickResolution = Exclude<TaskResolution, "wont_do">;

/** Picks the task that delivered (or duplicates) `tasks`, then closes them against that task. */
export function CloseTaskDialog({
  tasks,
  resolution,
  onOpenChange,
}: {
  /** One task, or the picked cards for a bulk "done by". */
  tasks: ReadonlyArray<Pick<TaskSummary, "id" | "number" | "numberPrefix" | "projectId">>;
  /** null keeps the dialog closed. */
  resolution: PickResolution | null;
  onOpenChange: (open: boolean) => void;
}) {
  const [query, setQuery] = useState("");
  // Keep the last resolution while the dialog animates out, so its title and list don't blank.
  const [shown, setShown] = useState(resolution);
  if (resolution && resolution !== shown) setShown(resolution);
  // Start each opening with an empty search.
  const [wasOpen, setWasOpen] = useState(resolution !== null);
  if (wasOpen !== (resolution !== null)) {
    setWasOpen(resolution !== null);
    if (resolution) setQuery("");
  }
  const board = useBoard().data;
  const { mutate: resolveTask, isPending, variables } = useResolveTask();
  const { closeAgainst } = useBulkActions();
  const candidates = closeCandidates(board?.tasks ?? [], tasks, query);
  const [first] = tasks;
  // The task a bulk close is being made against.
  const [closing, setClosing] = useState<string | null>(null);
  const against = isPending ? variables.byTask : closing;
  const busy = isPending || closing !== null;

  const pick = (byTask: string) => {
    if (!shown || !first || busy) return;
    if (tasks.length > 1) {
      // One run only: a second pick or Enter while it is in flight would close the tasks again. The summary toast
      // says what failed, and the dialog closes either way so a retry can't re-close the ones that went through.
      setClosing(byTask);
      void closeAgainst(tasks, shown, byTask).finally(() => {
        setClosing(null);
        onOpenChange(false);
      });
      return;
    }
    // An epic's open tasks close with it: say which before closing it.
    const open = epicOpenTasks(board?.tasks ?? [], first.id);
    const by = board?.tasks.find((t) => t.id === byTask);
    if (open.length > 0 && by) {
      onOpenChange(false);
      useDialogs.getState().openCloseEpic({ epic: first, open, resolution: shown, by });
      return;
    }
    resolveTask(
      { id: first.id, resolution: shown, byTask },
      {
        onSuccess: () => onOpenChange(false),
      },
    );
  };

  return (
    <Dialog open={resolution !== null} onOpenChange={onOpenChange}>
      <DialogPopup className="w-full sm:w-[28rem]">
        <DialogHeader>
          <DialogTitle>{shown ? closeDialogTitle(tasks, shown) : null}</DialogTitle>
          <DialogDescription>
            {tasks.length === 1 ? "It moves" : "They move"} to Done without needing a plan, and the other task shows it
            also resolved {tasks.map((t) => taskLabel(t)).join(", ")}.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="flex min-h-0 flex-col gap-2">
          <Input
            autoFocus
            type="search"
            aria-label="Find a task"
            placeholder="Search by #number or title"
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
            onKeyDown={(event) => {
              const top = candidates[0];
              if (event.key !== "Enter" || !top) return;
              event.preventDefault();
              pick(top.id);
            }}
          />
          <ul className="flex max-h-72 flex-col overflow-y-auto" aria-label="Tasks">
            {candidates.map((candidate) => {
              const project =
                candidate.projectId === first?.projectId
                  ? null
                  : board?.projects.find((p) => p.id === candidate.projectId);
              return (
                <li key={candidate.id}>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => pick(candidate.id)}
                    className="flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm outline-none hover:bg-accent focus-visible:bg-accent disabled:opacity-60"
                  >
                    <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
                      {taskLabel(candidate)}
                    </span>
                    <span className="min-w-0 flex-1 truncate">{candidate.title}</span>
                    {project ? <span className="shrink-0 text-xs text-muted-foreground">{project.title}</span> : null}
                    {busy && against === candidate.id ? (
                      <Spinner size="sm" className="shrink-0" aria-label="Closing" />
                    ) : null}
                  </button>
                </li>
              );
            })}
            {candidates.length === 0 ? (
              <li className="px-2 py-3 text-center text-xs text-muted-foreground">No matching tasks</li>
            ) : null}
          </ul>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="ghost" />}>Cancel</DialogClose>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

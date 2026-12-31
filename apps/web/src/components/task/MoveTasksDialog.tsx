import {
  TASK_MOVES_PATH,
  taskBoardUrl,
  type BoardList,
  type TaskMoveInput,
  type TaskMovePreview,
  type TaskMoveRequest,
  type TaskMoveResult,
  approvalLine,
  movedNumbers,
  taskMoveNotes,
  taskMovesLine,
  tasksMovedLine,
} from "@repo/contracts";
import { useMutation, useQuery } from "@tanstack/react-query";
import { ArrowRightLeftIcon } from "lucide-react";
import { useState } from "react";
import { BoardSelect, MoveNotes, MoveRefusals, PreviewFailed, PreviewLoading } from "~/components/boards/MovePreview";
import { moveTargets } from "~/components/boards/movePreview.logic";
import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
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
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "~/components/ui/select";
import { Spinner } from "~/components/ui/spinner";
import { api } from "~/lib/api";
import { clearSettledError, currentAnswer } from "~/lib/request.logic";
import { cn } from "~/lib/utils";
import { goToBoard } from "~/state/boards";
import type { MovingTasks } from "~/state/ui";
import { allPlaced, movingName, placed, skippedLine, targetHint, tooManyLine } from "./moveTasks.logic";

/**
 * Moves one task or the picked cards to another board of the server, into projects that board has
 * (docs/features/project-moves.md#moving-single-tasks). Like a project's move, it asks the server what the move would do
 * first, and moves only when nothing stands in the way.
 */
export function MoveTasksDialog({
  moving: { tasks, skipped, onMoved },
  list,
  onClose,
}: {
  moving: MovingTasks;
  list: BoardList;
  onClose: () => void;
}) {
  const boards = moveTargets(list);
  const [board, setBoard] = useState(boards[0]?.id ?? "");
  // The projects there the user chose, by the project the tasks are in; the rest go into their match.
  const [into, setInto] = useState<Record<string, string>>({});
  const move = useMutation({
    mutationFn: (input: TaskMoveRequest) => api<TaskMoveResult>(TASK_MOVES_PATH, { body: input }),
    onSuccess: () => onMoved?.(),
  });
  const done = move.data;
  const input: TaskMoveInput = { taskIds: tasks.map((t) => t.id), board, into };
  const tooMany = tooManyLine(tasks.length);
  const preview = useQuery({
    queryKey: ["taskMovePreview", input] as const,
    queryFn: ({ signal }) => api<TaskMovePreview>(`${TASK_MOVES_PATH}/preview`, { body: input, signal }),
    staleTime: 0,
    // After the move the tasks are gone from here, and there is nothing left to preview.
    enabled: !done && !move.isPending && tooMany === null && board !== "",
    // Choosing a project keeps the choices in place while the server is asked again; another board has other ones.
    placeholderData: (data, query) => (query?.queryKey[1].board === board ? data : undefined),
  });
  const shown = preview.data;
  const ready =
    currentAnswer(preview) &&
    shown !== undefined &&
    shown.refusals.length === 0 &&
    allPlaced(shown) &&
    !move.isPending &&
    !done;
  const name = movingName(tasks);
  const [only] = tasks;
  const single = tasks.length === 1;
  const stays = skippedLine(skipped);

  const pickBoard = (next: string) => {
    clearSettledError(move);
    setInto({});
    setBoard(next);
  };
  const pickProject = (project: string, target: string) => {
    clearSettledError(move);
    setInto((chosen) => ({ ...chosen, [project]: target }));
  };

  return (
    <Dialog open onOpenChange={(next) => !next && !move.isPending && onClose()}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          {/* Clear of the close button, which sits over the title's end at a phone's width. */}
          <DialogTitle className="pe-6">{done ? `Moved ${name}` : `Move ${name} to another board`}</DialogTitle>
          <DialogDescription>
            {done
              ? `${single ? "Its old number and links" : "Their old numbers and links"} here lead to ${single ? "it" : "them"} there.`
              : single
                ? only!.title
                : "Each with its plan, notes, images, links and history."}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="flex flex-col gap-4 text-sm">
          {done ? (
            <MoveDone result={done} stays={stays} />
          ) : (
            // Locked while it moves: an edit then would send a second move.
            <fieldset disabled={move.isPending} className="flex min-w-0 flex-col gap-4">
              <BoardSelect
                items={boards.map((b) => ({ value: b.id, label: b.name, color: b.color }))}
                value={board}
                disabled={move.isPending}
                onPick={pickBoard}
              />
              {tooMany ? (
                <Alert variant="warning">
                  <AlertTitle>{tooMany}</AlertTitle>
                </Alert>
              ) : preview.error ? (
                <PreviewFailed
                  error={preview.error.message}
                  busy={preview.isFetching}
                  onRetry={() => void preview.refetch()}
                />
              ) : shown ? (
                <PreviewBody
                  preview={{ ...shown, projects: placed(shown, into) }}
                  asking={preview.isFetching}
                  locked={move.isPending}
                  stays={stays}
                  onProject={pickProject}
                />
              ) : (
                <PreviewLoading />
              )}
              {move.error ? (
                <Alert variant="error">
                  <AlertTitle>Couldn&apos;t move {single ? "it" : "them"}</AlertTitle>
                  <AlertDescription>{move.error.message}</AlertDescription>
                </Alert>
              ) : null}
            </fieldset>
          )}
        </DialogPanel>
        <DialogFooter>
          {done ? (
            <>
              <Button size="sm" variant="outline" onClick={onClose}>
                Stay here
              </Button>
              <Button
                size="sm"
                onClick={() =>
                  // Another board's page: a page load, as switching boards is.
                  single ? window.location.assign(taskBoardUrl(done.board.path, only!.id)) : goToBoard(done.board)
                }
              >
                {single ? `Open it on ${done.board.name}` : `Open ${done.board.name}`}
              </Button>
            </>
          ) : (
            <>
              <Button size="sm" variant="outline" disabled={move.isPending} onClick={onClose}>
                Cancel
              </Button>
              <Button
                size="sm"
                disabled={!ready}
                onClick={() => ready && move.mutate({ ...input, assigned: shown.assigned })}
              >
                {move.isPending ? <Spinner className="size-3.5" /> : <ArrowRightLeftIcon />}
                {move.isPending ? "Moving…" : single ? "Move task" : `Move ${name}`}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function PreviewBody({
  preview,
  asking,
  locked,
  stays,
  onProject,
}: {
  preview: TaskMovePreview;
  /** While the server is asked again after a choice: what is shown is from before it. */
  asking: boolean;
  locked: boolean;
  stays: string | null;
  onProject: (project: string, target: string) => void;
}) {
  const { from, to, projects, targets } = preview;
  return (
    <div className="flex flex-col gap-3">
      {to && targets.length > 0 ? (
        <ul className="flex flex-col gap-3">
          {projects.map((project) => (
            <li key={project.id} className="flex min-w-0 flex-col gap-1">
              <span className="text-xs font-medium text-foreground/80">
                {projects.length === 1
                  ? `Project on ${to.name}`
                  : `${project.title} (${project.tasks.toLocaleString()} ${project.tasks === 1 ? "task" : "tasks"}) goes into`}
              </span>
              <Select
                items={targets.map((t) => ({ value: t.id, label: t.title }))}
                value={project.into?.id ?? null}
                disabled={locked}
                onValueChange={(next) => next && onProject(project.id, next)}
              >
                <SelectTrigger size="sm" aria-label={`Project on ${to.name} for ${project.title}`}>
                  <SelectValue placeholder="Choose a project…" />
                </SelectTrigger>
                <SelectPopup>
                  {targets.map((target) => (
                    <SelectItem key={target.id} value={target.id}>
                      {target.title}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              <span
                className={cn("text-xs", project.into === null ? "text-warning-foreground" : "text-muted-foreground")}
              >
                {targetHint(project)}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      <MoveRefusals refusals={preview.refusals} />
      <div aria-busy={asking} className={cn("flex flex-col gap-3 transition-opacity", asking && "opacity-60")}>
        <p>
          <span className="font-medium">Moves {taskMovesLine(preview)}</span>{" "}
          <span className="text-muted-foreground">
            from &ldquo;{from.name}&rdquo;{to ? <> to &ldquo;{to.name}&rdquo;</> : null}.{" "}
            {approvalLine(preview.tasks.length)}
          </span>
        </p>
        {stays ? <p className="text-xs text-muted-foreground">{stays}</p> : null}
        <MoveNotes notes={taskMoveNotes(preview)} />
      </div>
    </div>
  );
}

function MoveDone({ result, stays }: { result: TaskMoveResult; stays: string | null }) {
  const numbers = movedNumbers(result);
  return (
    <div className="flex flex-col gap-2">
      <p>{tasksMovedLine(result)}</p>
      {numbers ? <MoveNotes notes={[numbers]} /> : null}
      {stays ? <p className="text-xs text-muted-foreground">{stays}</p> : null}
    </div>
  );
}

import { taskLabel, type Machine, type Project } from "@repo/contracts";
import { useId, useRef, useState } from "react";

import { useOpenTask } from "~/components/board/boardNavigation";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { ProjectFavicon } from "~/components/project/ProjectFavicon";
import { sailUpdate } from "~/components/task/automation.logic";
import { placementOf } from "~/components/task/runOn.logic";
import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Badge } from "~/components/ui/badge";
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
import { toastManager } from "~/components/ui/toast";
import { useFleet } from "~/state/fleet";
import { useUpdateTask } from "~/state/mutations";
import { useBoard } from "~/state/queries";
import { useDialogs } from "~/state/ui";
import {
  dontStartResult,
  fromText,
  looksOnOpen,
  machineText,
  outcomeOf,
  startLabel,
  startResult,
  startRows,
  stillAnswered,
  tasksToStart,
  tickableAtOnce,
  withArrivals,
  withDepartures,
  withoutTicks,
  withTicks,
  type Answered,
  type StartAnswers,
  type StartLooks,
  type StartOutcome,
  type StartRow,
} from "./startTasks.logic";

/** Between a row's facts. The space before the dot doesn't break, so no line starts with one. */
const DOT = "\u00a0· ";
const NO_PROJECTS: Project[] = [];
const NO_LOOKS: StartLooks = {};

/**
 * "Start these tasks?" (useDialogs().openStartTasks, ADR 0053): the tasks Sail is on for that wait for the owner's yes,
 * and one button that gives it to the ticked ones, each at the version its row showed.
 */
export function StartTasksDialog() {
  const asked = useDialogs((s) => s.startTasks);
  const close = useDialogs((s) => s.closeStartTasks);
  const board = useBoard().data;
  const machines = useFleet(asked).data?.machines;
  const projects = board?.projects ?? NO_PROJECTS;
  const { mutateAsync: updateTask } = useUpdateTask({ silent: true });
  const openTask = useOpenTask();

  const [looks, setLooks] = useState(NO_LOOKS);
  const [answered, setAnswered] = useState<Answered>({});
  // Answers of which some didn't go through. What the window says of them goes by the rows there now.
  const [left, setLeft] = useState<{ kind: "start" | "dont"; answers: StartAnswers } | null>(null);
  const [busy, setBusy] = useState<"start" | "dont" | null>(null);
  // The rows as they were at a click: the board takes each task off the list as its yes lands. They also stay while the
  // window animates out.
  const [held, setHeld] = useState<StartRow[] | null>(null);
  const said = useRef<HTMLDivElement>(null);

  // What it shows is noted as it opens, and not before the board is there to show.
  const open = asked && board !== undefined;
  // Also while the owner is away reading one: a task that leaves the list meanwhile and comes back is asked for anew.
  const watching = board !== undefined && (open || Object.keys(looks).length > 0);
  const waiting = watching ? tasksToStart(board.tasks) : [];
  const [wasOpen, setWasOpen] = useState(false);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setLooks(looksOnOpen(looks, waiting));
      setAnswered({});
      setLeft(null);
      setHeld(null);
    }
  } else if (watching && busy === null) {
    // Not while answers are on their way: a row that couldn't be saved keeps its tick.
    const kept = withDepartures(looks, waiting);
    const noted = open && held === null ? withArrivals(kept, waiting) : kept;
    if (noted !== looks) setLooks(noted);
    const unsettled = stillAnswered(answered, waiting);
    if (unsettled !== answered) setAnswered(unsettled);
  }

  const rows = held ?? startRows(waiting, looks, answered);
  const ticked = rows.filter((row) => row.ticked);
  const resultOf = (kind: "start" | "dont", answers: StartAnswers) =>
    (kind === "start" ? startResult : dontStartResult)(answers, rows);
  const result = left && resultOf(left.kind, left.answers);

  const dismiss = () => {
    if (busy) return;
    setHeld(rows);
    setLooks(NO_LOOKS);
    close();
  };
  /** To read one first. The window keeps what it showed, so coming back says what changed since. */
  const read = (taskId: string) => {
    setHeld(rows);
    close();
    void openTask(taskId);
  };

  const answer = async (kind: "start" | "dont") => {
    const chosen = ticked;
    if (busy || chosen.length === 0) return;
    setBusy(kind);
    setHeld(rows);
    setLeft(null);
    const answers = await Promise.all(
      chosen.map(async ({ task }): Promise<{ task: StartRow["task"]; outcome: StartOutcome }> => {
        try {
          // The row's task, not the board's: its version is what was on screen.
          const reply = await updateTask({ id: task.id, ...sailUpdate(task, kind === "start") });
          return { task, outcome: kind === "start" ? outcomeOf(reply) : "approved" };
        } catch {
          return { task, outcome: "failed" };
        }
      }),
    );
    setBusy(null);
    const done = answers.filter((a) => a.outcome === "approved").map((a) => a.task);
    const outcome = resultOf(kind, answers);
    if (!outcome.problem) toastManager.add({ type: "success", title: outcome.title });
    // The ones left unticked stay for later. Saying which not to start is usually the first half of saying yes to the rest.
    if (!outcome.problem && (kind === "start" || done.length === rows.length)) {
      setLooks(NO_LOOKS);
      close();
      return;
    }
    setLooks((was) =>
      withoutTicks(
        was,
        done.map((t) => t.id),
      ),
    );
    setAnswered((was) => ({ ...was, ...Object.fromEntries(done.map((t) => [t.id, t.gate?.version ?? null])) }));
    setHeld(null);
    if (outcome.problem) setLeft({ kind, answers });
    // The pressed button was disabled meanwhile, which drops the keyboard's place: Tab goes on from the result.
    said.current?.focus();
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && dismiss()}>
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Start these tasks?</DialogTitle>
          <DialogDescription>
            {rows.length === 0
              ? "The tasks Sail is on for wait here until you say yes."
              : "Sail is on for them, but nothing starts until you say yes. Your yes is for each task as it is now: open one to read it first."}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="space-y-3">
          <div ref={said} role="status" tabIndex={-1} className="outline-none empty:mb-0">
            {result ? (
              <Alert variant="warning">
                <AlertTitle>{result.title}</AlertTitle>
                <AlertDescription>{result.problem}</AlertDescription>
              </Alert>
            ) : null}
          </div>
          {rows.length === 0 ? (
            <p className="rounded-xl border border-border bg-card/40 p-4 text-sm text-muted-foreground">
              No task waits for your yes.
            </p>
          ) : (
            <>
              {rows.length > 1 ? (
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <span className="tabular-nums">
                    {ticked.length} of {rows.length} ticked
                  </span>
                  <Button
                    size="xs"
                    variant="ghost"
                    className="ms-auto"
                    disabled={busy !== null}
                    onClick={() => setLooks(withTicks(looks, tickableAtOnce(rows), true))}
                  >
                    Select all
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={busy !== null}
                    onClick={() => setLooks(withTicks(looks, tickableAtOnce(rows), false))}
                  >
                    Select none
                  </Button>
                </div>
              ) : null}
              <ul className="flex flex-col divide-y divide-border/50 rounded-xl border border-border/60 bg-card/40">
                {rows.map((row) => (
                  <Row
                    key={row.task.id}
                    row={row}
                    project={projects.find((p) => p.id === row.task.projectId)}
                    machines={machines}
                    disabled={busy !== null}
                    onTick={(on) => setLooks(withTicks(looks, [row.task], on))}
                    onRead={() => read(row.task.id)}
                  />
                ))}
              </ul>
            </>
          )}
        </DialogPanel>
        <DialogFooter>
          {rows.length === 0 ? (
            <Button variant="outline" onClick={dismiss}>
              Close
            </Button>
          ) : (
            <EditingControls>
              <Button
                variant="ghost"
                busy={busy === "dont"}
                disabled={busy !== null || ticked.length === 0}
                title="Turns Sail off for the ticked tasks"
                onClick={() => void answer("dont")}
              >
                Don&apos;t start these
              </Button>
              <Button
                busy={busy === "start"}
                // A yes covers the machine too, so not before the rows can name it.
                disabled={busy !== null || ticked.length === 0 || !machines}
                onClick={() => void answer("start")}
              >
                {startLabel(ticked.length)}
              </Button>
            </EditingControls>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function Row({
  row: { task, merges, ticked, mark },
  project,
  machines,
  disabled,
  onTick,
  onRead,
}: {
  row: StartRow;
  project: Project | undefined;
  machines: readonly Machine[] | undefined;
  disabled: boolean;
  onTick: (on: boolean) => void;
  onRead: () => void;
}) {
  const detailId = useId();
  const facts = [
    fromText(task.gate),
    machineText(machines ? placementOf(task, project, machines) : null),
    merges ? "Sail may merge it" : "You merge it",
  ].filter((fact) => fact !== null);
  return (
    <li className="flex items-start">
      {/* The label is the whole left edge of the row, so a thumb hits it. */}
      <label className="flex shrink-0 cursor-pointer self-stretch px-3 py-2.5 has-disabled:cursor-default">
        <input
          type="checkbox"
          className="mt-0.5 size-4 accent-primary outline-none focus-visible:ring-2 focus-visible:ring-ring"
          checked={ticked}
          disabled={disabled}
          aria-label={`Start ${taskLabel(task)} ${task.title}`}
          aria-describedby={detailId}
          onChange={(event) => onTick(event.currentTarget.checked)}
        />
      </label>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5 py-2 pe-3">
        <div className="flex min-w-0 items-start gap-2 text-sm">
          <span className="shrink-0 font-mono text-xs leading-5 text-muted-foreground tabular-nums">
            {taskLabel(task)}
          </span>
          <button
            type="button"
            disabled={disabled}
            title="Open the task to read it"
            className="min-w-0 cursor-pointer rounded-sm text-left leading-5 outline-none wrap-anywhere enabled:hover:underline focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default"
            onClick={onRead}
          >
            {task.title}
          </button>
          {mark ? (
            <Badge
              variant={mark === "changed" ? "warning" : "outline"}
              size="sm"
              className="ms-auto"
              title={
                mark === "changed"
                  ? "It changed since you saw it here. Read it again, then tick it"
                  : "It came in while this was open"
              }
            >
              {mark === "changed" ? "Changed" : "New"}
            </Badge>
          ) : null}
        </div>
        <p id={detailId} className="text-xs text-muted-foreground wrap-anywhere">
          {project ? (
            <>
              <ProjectFavicon
                title={project.title}
                icon={project.icon}
                className="me-1 inline-block size-3 align-[-1.5px]"
              />
              {project.title}
              {DOT}
            </>
          ) : null}
          {facts.join(DOT)}
        </p>
      </div>
    </li>
  );
}

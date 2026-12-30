import {
  taskLabel,
  MAX_PLAN_TASKS,
  offSkillText,
  PLAN_DEPTHS,
  planTasksPrompt,
  type PlanDepth,
  type Project,
  type TaskSummary,
} from "@repo/contracts";
import { boardUrl } from "~/lib/boardAddress";
import { pastedMcpName } from "~/lib/serverRole";
import { useState } from "react";
import { pickedAmong, plannableTasks } from "~/components/board/boardSelection.logic";
import { copyPrompt } from "~/components/task/InlineInput";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { useBoard, useBoardProject, useSettings } from "~/state/queries";
import { useSkillLibrary } from "~/state/skills";
import { useBoardPick, useDialogs, usePlanDepth } from "~/state/ui";
import { planSkillOf } from "./handoff.logic";
import { PLAN_DEPTH_TEXT } from "./planChoice.logic";
import { lastPlanDepth } from "./PlanPicker";

/** The planning prompt for these tasks, with the skill the project (or the board) chose. */
function usePlanPrompt(project: Project, tasks: readonly TaskSummary[], depth: PlanDepth) {
  const settings = useSettings().data;
  const skills = useSkillLibrary().data;
  const skill = planSkillOf(project, settings);
  // A pasted prompt gets the suggested name for the board's MCP server.
  return () =>
    planTasksPrompt({
      project,
      tasks,
      skill,
      depth,
      skillText: offSkillText(skill, skills ?? []),
      boardUrl: boardUrl(),
      mcpName: pastedMcpName(),
    });
}

/**
 * "Plan tasks…" from a lane header (useDialogs().openPlanPicker): the project's tasks a planning session can take,
 * the cards picked on the board ticked; it copies the prompt for a session the user starts themselves.
 */
export function PlanTasksDialog() {
  const picker = useDialogs((s) => s.planPicker);
  const close = useDialogs((s) => s.closePlanPicker);
  const project = useBoardProject(picker?.projectId);
  return (
    <Dialog open={!!picker} onOpenChange={(open) => !open && close()}>
      <DialogPopup className="max-w-lg">
        {project && picker ? <Picker key={project.id} project={project} onDone={close} /> : null}
      </DialogPopup>
    </Dialog>
  );
}

function Picker({ project, onDone }: { project: Project; onDone: () => void }) {
  const boardTasks = useBoard().data?.tasks;
  // Read once, so the list doesn't reorder or lose a row under the pointer while the board changes.
  const [tasks] = useState(() => plannableTasks(boardTasks ?? [], project.id));
  const [checked, setChecked] = useState(() => pickedAmong(useBoardPick.getState().picked, tasks));
  const [depth, setDepth] = useState(lastPlanDepth);
  const chosen = tasks.filter((t) => checked.includes(t.id));
  const promptFor = usePlanPrompt(project, chosen, depth);
  const tooMany = chosen.length > MAX_PLAN_TASKS;

  const toggle = (id: string) => setChecked((ids) => (ids.includes(id) ? ids.filter((i) => i !== id) : [...ids, id]));

  const submit = () => {
    if (chosen.length === 0 || tooMany) return;
    copyPrompt(promptFor(), depth === "quick" ? "quick plan prompt" : "planning prompt");
    usePlanDepth.getState().remember(depth);
    useBoardPick.getState().clearPicked();
    onDone();
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>Plan tasks</DialogTitle>
        <DialogDescription>
          One session writes a plan for each task you tick in {project.title}. Ctrl/⌘-click cards on the board to tick
          them here.
        </DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-2 px-6">
        {tasks.length === 0 ? (
          <p className="rounded-xl border border-border bg-card-faint-40 p-4 text-sm text-muted-foreground">
            No task here needs a plan: Backlog tasks and open tasks without a plan show up here.
          </p>
        ) : (
          <>
            <div className="flex flex-col gap-1.5">
              <ToggleGroup
                aria-label="Planning"
                value={[depth]}
                onValueChange={(next) => {
                  const picked = PLAN_DEPTHS.find((d) => d === next[0]);
                  if (picked) setDepth(picked);
                }}
              >
                {PLAN_DEPTHS.map((d) => (
                  <Toggle key={d} value={d}>
                    {PLAN_DEPTH_TEXT[d].label}
                  </Toggle>
                ))}
              </ToggleGroup>
              <p className="text-xs text-muted-foreground">{PLAN_DEPTH_TEXT[depth].hint}.</p>
            </div>
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <span className="tabular-nums">
                {chosen.length} of {tasks.length} ticked
              </span>
              <Button size="xs" variant="ghost" className="ms-auto" onClick={() => setChecked(tasks.map((t) => t.id))}>
                Select all
              </Button>
              <Button size="xs" variant="ghost" onClick={() => setChecked([])}>
                Select none
              </Button>
            </div>
            <ul className="flex max-h-80 flex-col overflow-y-auto rounded-xl border border-border/60 bg-card-faint-40 p-1">
              {tasks.map((task) => (
                <li key={task.id}>
                  <label className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-sm hover:bg-accent/50">
                    <input
                      type="checkbox"
                      className="size-4 shrink-0 accent-primary"
                      checked={checked.includes(task.id)}
                      onChange={() => toggle(task.id)}
                    />
                    <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
                      {taskLabel(task)}
                    </span>
                    <span className="min-w-0 truncate">{task.title}</span>
                    {task.status !== "backlog" ? (
                      <span className="ms-auto shrink-0 text-xs text-muted-foreground">no plan</span>
                    ) : null}
                  </label>
                </li>
              ))}
            </ul>
            {tooMany ? (
              <p className="text-xs text-warning light:text-warning-foreground">
                One session takes up to {MAX_PLAN_TASKS} tasks.
              </p>
            ) : null}
          </>
        )}
      </div>
      <DialogFooter>
        <Button variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        <Button disabled={chosen.length === 0 || tooMany} onClick={submit}>
          Copy prompt
        </Button>
      </DialogFooter>
    </>
  );
}

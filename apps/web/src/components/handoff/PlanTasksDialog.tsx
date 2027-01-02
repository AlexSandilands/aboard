import {
  taskLabel,
  MAX_PLAN_TASKS,
  PLAN_DEPTHS,
  type PlanDepth,
  type Project,
  type TaskSummary,
} from "@repo/contracts";
import { pastedMcpName } from "~/lib/serverRole";
import { useState } from "react";
import { pickedAmong, plannableTasks } from "~/components/board/boardSelection.logic";
import { copyPrompt } from "~/components/task/InlineInput";
import { Button } from "~/components/ui/button";
import { Dialog, DialogFooter, DialogHeader, DialogPopup, DialogTitle } from "~/components/ui/dialog";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { useBoard, useBoardProject } from "~/state/queries";
import { useBoardPick, useDialogs, usePlanDepth, type PlanStart } from "~/state/ui";
import { PLAN_DEPTH_TEXT } from "./planChoice.logic";
import { PlanLaunch } from "./PlanLaunch";
import { lastPlanDepth } from "./PlanPicker";
import { usePlanPrompt } from "./usePlanPrompt";

/**
 * "Plan tasks…" from a lane header or the card menu (useDialogs().openPlanPicker): the project's tasks a planning session
 * can take, the cards picked on the board ticked. It then copies the prompt for a session the user starts themselves, or
 * goes on to the window that starts one on a machine (PlanLaunch).
 */
export function PlanTasksDialog() {
  const picker = useDialogs((s) => s.planPicker);
  const close = useDialogs((s) => s.closePlanPicker);
  const project = useBoardProject(picker?.projectId);
  return (
    <Dialog open={!!picker} onOpenChange={(open) => !open && close()}>
      {/* As wide as the other launch windows once it is one. */}
      <DialogPopup className="max-w-lg has-data-plan-launch:max-w-220">
        {project && picker ? (
          <PlanTasks key={project.id} project={project} start={picker.start} onDone={close} />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

/** What the picker holds, kept while the launch window is open so Back finds it as it was. */
interface Chosen {
  ticked: readonly string[];
  depth: PlanDepth;
}

function PlanTasks({ project, start, onDone }: { project: Project; start: PlanStart; onDone: () => void }) {
  const boardTasks = useBoard().data?.tasks;
  // Read once, so the list doesn't reorder or lose a row under the pointer while the board changes.
  const [tasks] = useState(() => plannableTasks(boardTasks ?? [], project.id));
  const [chosen, setChosen] = useState<Chosen>(() => ({
    ticked: pickedAmong(useBoardPick.getState().picked, tasks),
    depth: lastPlanDepth(),
  }));
  const [launching, setLaunching] = useState(false);
  const toPlan = tasks.filter((t) => chosen.ticked.includes(t.id));
  const promptFor = usePlanPrompt(project, toPlan, chosen.depth);
  const planned = () => {
    useBoardPick.getState().clearPicked();
    onDone();
  };
  if (launching && start !== "copy") {
    return (
      <PlanLaunch
        project={project}
        tasks={toPlan}
        depth={chosen.depth}
        start={start}
        promptFor={promptFor}
        onBack={() => setLaunching(false)}
        onStarted={planned}
      />
    );
  }
  return (
    <Picker
      tasks={tasks}
      chosen={chosen}
      onChange={setChosen}
      submitLabel={start === "copy" ? "Copy prompt" : "Continue"}
      onSubmit={() => {
        usePlanDepth.getState().remember(chosen.depth);
        if (start !== "copy") return setLaunching(true);
        // A pasted prompt gets the suggested name for the board's MCP server.
        const prompt = promptFor({ mcpName: pastedMcpName() });
        copyPrompt(prompt, chosen.depth === "quick" ? "quick plan prompt" : "planning prompt");
        planned();
      }}
      onCancel={onDone}
    />
  );
}

function Picker({
  tasks,
  chosen: { ticked, depth },
  onChange,
  submitLabel,
  onSubmit,
  onCancel,
}: {
  tasks: readonly TaskSummary[];
  chosen: Chosen;
  onChange: (chosen: Chosen) => void;
  submitLabel: string;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  const tooMany = ticked.length > MAX_PLAN_TASKS;
  const setTicked = (next: readonly string[]) => onChange({ ticked: next, depth });
  const toggle = (id: string) => setTicked(ticked.includes(id) ? ticked.filter((i) => i !== id) : [...ticked, id]);

  return (
    <>
      <DialogHeader>
        <DialogTitle>Plan tasks</DialogTitle>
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
                  if (picked) onChange({ ticked, depth: picked });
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
                {ticked.length} of {tasks.length} ticked
              </span>
              <Button size="xs" variant="ghost" className="ms-auto" onClick={() => setTicked(tasks.map((t) => t.id))}>
                Select all
              </Button>
              <Button size="xs" variant="ghost" onClick={() => setTicked([])}>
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
                      checked={ticked.includes(task.id)}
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
        <Button variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button disabled={ticked.length === 0 || tooMany} onClick={onSubmit}>
          {submitLabel}
        </Button>
      </DialogFooter>
    </>
  );
}

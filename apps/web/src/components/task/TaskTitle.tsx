import { taskLabel } from "@repo/contracts";
import type { Project, TaskDetail } from "@repo/contracts";
import { useState, type ReactNode } from "react";

import { GroupIcon } from "lucide-react";
import { useOpenTask } from "~/components/board/boardNavigation";
import { ProjectFavicon } from "~/components/project/ProjectFavicon";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { formatRelativeTimeLabel } from "~/lib/timestampFormat";
import { useUpdateTask } from "~/state/mutations";
import { TaskLabels } from "~/components/labels/TaskLabels";
import { InlineInput } from "./InlineInput";

/**
 * The top of the page: the click-to-edit title at full width, what the task belongs to and who made it, then its labels
 * with `actions` beside them.
 */
export function TaskTitle({
  task,
  project,
  actions,
}: {
  task: TaskDetail;
  project: Project | undefined;
  actions?: ReactNode;
}) {
  const [editing, setEditing] = useState(false);
  const { mutate: updateTask } = useUpdateTask();
  const openTask = useOpenTask();
  return (
    <div className="flex flex-col gap-2">
      <EditingControls>
        {editing ? (
          <InlineInput
            ariaLabel="Task title"
            size="lg"
            value={task.title}
            onCommit={(title) => {
              setEditing(false);
              updateTask({ id: task.id, title });
            }}
            onCancel={() => setEditing(false)}
          />
        ) : (
          <h2 className="min-w-0">
            <button
              type="button"
              onClick={() => setEditing(true)}
              className="-mx-1 w-[calc(100%+0.5rem)] cursor-text rounded-md px-1 text-left text-lg leading-snug font-semibold text-foreground wrap-anywhere outline-none hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-ring"
            >
              {task.title}
            </button>
          </h2>
        )}
      </EditingControls>
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        {project ? (
          <span className="inline-flex min-w-0 items-center gap-1.5 text-foreground/80">
            <ProjectFavicon title={project.title} icon={project.icon} />
            <span className="min-w-0 truncate">{project.title}</span>
          </span>
        ) : null}
        {task.parent ? (
          <button
            type="button"
            title={`In epic ${taskLabel(task.parent)} ${task.parent.title}`}
            onClick={() => void openTask(task.parent!.id)}
            className="inline-flex min-w-0 cursor-pointer items-center gap-1.5 rounded-sm text-foreground/80 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
          >
            <GroupIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="shrink-0 tabular-nums text-muted-foreground">{taskLabel(task.parent)}</span>
            <span className="min-w-0 truncate">{task.parent.title}</span>
          </button>
        ) : null}
        <span className="min-w-0 truncate">
          Created by {task.createdBy} · {formatRelativeTimeLabel(task.createdAt)}
        </span>
      </div>
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 pt-0.5">
        <TaskLabels task={task} />
        <div className="ms-auto -me-1.5">{actions}</div>
      </div>
    </div>
  );
}

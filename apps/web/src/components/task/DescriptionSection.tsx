import type { TaskDetail } from "@repo/contracts";
import { ChevronRightIcon, PencilIcon } from "lucide-react";
import { useState } from "react";

import { AttachmentThumbs } from "~/components/attachments/AttachmentThumbs";
import { nearRichEditor } from "~/components/editor/loadRichEditor";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { Markdown } from "~/components/markdown/Markdown";
import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import { useReadOnly } from "~/state/connection";
import { useUpdateTask } from "~/state/mutations";
import { MarkdownEditor } from "./MarkdownEditor";
import { usePanelTaskLinks } from "./PanelTaskLinks";
import { firstLine } from "./sections.logic";
import { useReadsLarge } from "./taskLayout";
import { TaskSection } from "./TaskSection";

/** The task's prose: what and why, then the plan's context folded under it. */
export function DescriptionSection({ task }: { task: TaskDetail }) {
  const { mutate: updateTask } = useUpdateTask();
  const readOnly = useReadOnly();
  const [editing, setEditing] = useState(false);
  const [context, setContext] = useState<"closed" | "open" | "editing">("closed");
  const text = task.description?.trim() ? task.description : null;
  const plan = task.planContext?.trim() ? task.planContext : null;
  return (
    <TaskSection
      title="Description"
      actions={
        text && !editing ? (
          <Button
            size="xs"
            variant="ghost-muted"
            disabled={readOnly}
            aria-label="Edit description"
            onClick={() => setEditing(true)}
          >
            <PencilIcon />
            Edit
          </Button>
        ) : null
      }
    >
      <div className="px-3 py-3 sm:px-4" {...nearRichEditor}>
        <Prose
          task={task}
          title="Description"
          text={text}
          placeholder="Add a description…"
          editing={editing}
          onEdit={setEditing}
          onSave={(description) => updateTask({ id: task.id, description })}
        />
      </div>
      <div>
        <div className="flex items-center gap-2 px-3 sm:px-4">
          <button
            type="button"
            aria-expanded={context !== "closed"}
            disabled={!plan && readOnly}
            onClick={() => setContext(context !== "closed" ? "closed" : plan ? "open" : "editing")}
            className="flex min-h-11 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md py-2 text-start outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          >
            <ChevronRightIcon
              aria-hidden
              className={cn(
                "size-4 shrink-0 text-muted-foreground transition-transform",
                context !== "closed" && "rotate-90",
              )}
            />
            <span className="shrink-0 text-sm font-medium">Plan context</span>
            {context === "closed" ? (
              <span className="min-w-0 truncate text-xs text-muted-foreground">
                {plan ? firstLine(plan) : "Add goals, constraints and decisions"}
              </span>
            ) : null}
          </button>
          {context === "open" ? (
            <Button
              size="xs"
              variant="ghost-muted"
              disabled={readOnly}
              aria-label="Edit plan context"
              onClick={() => setContext("editing")}
            >
              <PencilIcon />
              Edit
            </Button>
          ) : null}
        </div>
        {context !== "closed" ? (
          <div className="px-3 pb-3 sm:px-4" {...nearRichEditor}>
            <Prose
              task={task}
              title="Plan context"
              text={plan}
              placeholder="Add plan context: goals, constraints, decisions…"
              editing={context === "editing"}
              onEdit={(on) => setContext(on ? "editing" : "open")}
              onSave={(planContext) => updateTask({ id: task.id, planContext })}
            />
          </div>
        ) : null}
      </div>
    </TaskSection>
  );
}

/** Markdown that is read until it is edited; saves on blur or Ctrl/⌘+Enter. */
function Prose({
  task,
  title,
  text,
  placeholder,
  editing,
  onEdit,
  onSave,
}: {
  task: TaskDetail;
  title: string;
  text: string | null;
  placeholder: string;
  editing: boolean;
  onEdit: (on: boolean) => void;
  onSave: (next: string | null) => void;
}) {
  const readOnly = useReadOnly();
  const taskLinks = usePanelTaskLinks();
  const large = useReadsLarge();
  if (editing) {
    return (
      <EditingControls>
        <MarkdownEditor
          taskId={task.id}
          ariaLabel={title}
          tall={large}
          value={text ?? ""}
          placeholder={placeholder}
          onSave={(next) => {
            onEdit(false);
            if (next !== text) onSave(next);
          }}
          onCancel={() => onEdit(false)}
        />
      </EditingControls>
    );
  }
  if (!text) {
    return (
      <button
        type="button"
        disabled={readOnly}
        onClick={() => onEdit(true)}
        className="w-full cursor-text rounded-md text-left text-sm text-muted-foreground/70 outline-none hover:text-foreground/80 focus-visible:ring-2 focus-visible:ring-ring"
      >
        {placeholder}
      </button>
    );
  }
  return (
    <>
      <Markdown taskLinks={taskLinks} size={large ? "md" : "sm"}>
        {text}
      </Markdown>
      {large ? null : <AttachmentThumbs text={text} />}
    </>
  );
}

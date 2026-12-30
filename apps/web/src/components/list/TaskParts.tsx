import type { TaskSummary } from "@repo/contracts";
import { LockIcon, StarIcon, TriangleAlertIcon } from "lucide-react";
import { useMemo } from "react";
import { ATTENTION_TONE, AttentionIcon } from "~/components/board/attention";
import { attentionLabel } from "~/components/board/board.logic";
import { useAgentWorking } from "~/components/board/useAgentWorking";
import { cn } from "~/lib/utils";
import { splitMatches, taskNow, type TaskNow } from "./list.logic";

// What a computer's rows and a phone's cards both show of a task.

/** What is going on with a task (see `taskNow`). */
export function useTaskNow(task: TaskSummary): TaskNow | null {
  const working = useAgentWorking([task]);
  return useMemo(() => taskNow(task, working), [task, working]);
}

/** That, in a word or two with its icon. `iconOnly` leaves the words to a tooltip and to screen readers. */
export function NowMark({ now, iconOnly = false }: { now: TaskNow; iconOnly?: boolean }) {
  const text = iconOnly ? "sr-only" : "min-w-0 truncate";
  switch (now.kind) {
    case "attention":
      return (
        <span
          title={now.reason.message}
          className={cn("flex min-w-0 items-center gap-1.5", ATTENTION_TONE[now.reason.severity])}
        >
          <AttentionIcon severity={now.reason.severity} />
          <span className={text}>{attentionLabel(now.reason)}</span>
        </span>
      );
    case "approval":
      return (
        <span
          title="Sail is on for this task. It starts once you approve it"
          className={cn("flex min-w-0 items-center gap-1.5", ATTENTION_TONE.warning)}
        >
          <TriangleAlertIcon aria-hidden className="size-3.5 shrink-0" />
          <span className={text}>Needs approval</span>
        </span>
      );
    case "working":
      return (
        <span
          title="An agent is working on it"
          className="flex min-w-0 items-center gap-1.5 text-primary light:text-update-foreground"
        >
          <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-primary" />
          <span className={text}>Working</span>
        </span>
      );
    case "blocked":
      return (
        <span title={now.label} className="flex shrink-0 text-muted-foreground">
          <LockIcon aria-hidden className="size-3.5" />
          <span className="sr-only">{now.label}</span>
        </span>
      );
  }
}

/** The star of a priority task, which puts it first in its status. */
export function PriorityStar({ task }: { task: TaskSummary }) {
  if (!task.priority) return null;
  return (
    <span title="Priority" className="flex shrink-0 text-warning">
      <StarIcon aria-hidden className="size-3.5 fill-current" />
      <span className="sr-only">Priority</span>
    </span>
  );
}

/** A title with what the search matched in it marked. */
export function Highlighted({ text, search }: { text: string; search: string }) {
  const parts = splitMatches(text, search);
  return parts.map(({ text: part, match }, index) =>
    match ? (
      // oxlint-disable-next-line react/no-array-index-key -- the parts of one string, in order
      <mark key={index} className="rounded-xs bg-primary/25 text-inherit">
        {part}
      </mark>
    ) : (
      part
    ),
  );
}

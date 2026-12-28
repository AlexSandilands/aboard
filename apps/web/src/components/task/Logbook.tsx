import { actorTitle, type Project, type TaskDetail } from "@repo/contracts";
import {
  ArchiveIcon,
  ArrowRightIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDotIcon,
  CircleIcon,
  DotIcon,
  FolderInputIcon,
  LinkIcon,
  ListTodoIcon,
  ScanSearchIcon,
  MessageSquareTextIcon,
  PencilIcon,
  SparklesIcon,
  Trash2Icon,
} from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";

import { Markdown } from "~/components/markdown/Markdown";
import { usePanelTaskLinks } from "./PanelTaskLinks";
import { Input } from "~/components/ui/input";
import { Spinner } from "~/components/ui/spinner";
import { cn } from "~/lib/utils";
import { formatElapsedDurationLabel } from "~/lib/timestampFormat";
import { useAddNote } from "~/state/mutations";
import { describeEvent, type LogbookIcon } from "./logbook.logic";
import { stepIndexLabels } from "./plan.logic";
import { TaskSection } from "./TaskSection";
import { EditingControls } from "~/components/layout/OfflineBanner";

const ICON_CLASS = "size-3.5 text-muted-foreground/70";

const ICONS: Record<LogbookIcon, ReactNode> = {
  created: <SparklesIcon className={ICON_CLASS} />,
  status: <ArrowRightIcon className={ICON_CLASS} />,
  edit: <PencilIcon className={ICON_CLASS} />,
  note: <MessageSquareTextIcon className="size-3.5 text-info" />,
  plan: <ListTodoIcon className={ICON_CLASS} />,
  step_done: <CircleCheckIcon className="size-3.5 text-success" />,
  step_started: <CircleDotIcon className="size-3.5 text-primary" />,
  step_blocked: <CircleAlertIcon className="size-3.5 text-warning" />,
  step: <CircleIcon className={ICON_CLASS} />,
  link: <LinkIcon className={ICON_CLASS} />,
  archive: <ArchiveIcon className={ICON_CLASS} />,
  project: <FolderInputIcon className={ICON_CLASS} />,
  delete: <Trash2Icon className={ICON_CLASS} />,
  review: <ScanSearchIcon className={ICON_CLASS} />,
  review_clean: <ScanSearchIcon className="size-3.5 text-success" />,
  review_findings: <ScanSearchIcon className="size-3.5 text-warning" />,
  other: <DotIcon className={ICON_CLASS} />,
};

/** Handover input plus the task's event log, newest first (T3 WorkLog line style). */
export function Logbook({ task, projects }: { task: TaskDetail; projects: ReadonlyArray<Project> }) {
  // Held here rather than in the input: collapsing the section unmounts the input, not this.
  const [draft, setDraft] = useState("");
  const taskLinks = usePanelTaskLinks();
  const lines = useMemo(() => {
    const ctx = {
      steps: stepIndexLabels(task.phases),
      projectTitle: (id: string) => projects.find((p) => p.id === id)?.title,
    };
    return [...task.events].reverse().map((event) => ({ event, line: describeEvent(event, ctx) }));
  }, [task.events, task.phases, projects]);

  return (
    <TaskSection
      title="Logbook"
      actions={<span className="text-2xs text-muted-foreground tabular-nums">{task.events.length}</span>}
    >
      <div className="px-1.5">
        <EditingControls>
          <AddNoteInput taskId={task.id} draft={draft} onDraftChange={setDraft} />
        </EditingControls>
      </div>
      <ol className="mt-2 flex flex-col px-1.5">
        {lines.map(({ event, line }) => (
          <li key={event.id} className="py-0.5">
            <div className="flex min-h-6 min-w-0 items-center gap-1.5 text-[13px] leading-relaxed">
              <span className="flex size-5 shrink-0 items-center justify-center">{ICONS[line.icon]}</span>
              <span className={cn("min-w-0 flex-1 text-secondary-label", line.whole ? "wrap-break-word" : "truncate")}>
                <span className="font-medium text-foreground/80">{actorTitle(event.actor)}</span> {line.text}
              </span>
              <time
                dateTime={event.at}
                title={new Date(event.at).toLocaleString()}
                className="shrink-0 text-2xs text-muted-foreground tabular-nums"
              >
                {formatElapsedDurationLabel(event.at)}
              </time>
            </div>
            {line.quote ? (
              <div className="mb-1 ms-6.5 border-l-2 border-border ps-2.5">
                <Markdown size="xs" taskLinks={taskLinks}>
                  {line.quote}
                </Markdown>
              </div>
            ) : null}
          </li>
        ))}
        {lines.length === 0 ? <li className="py-1 text-xs text-muted-foreground">No entries yet.</li> : null}
      </ol>
    </TaskSection>
  );
}

/** Notes are handovers: what was done, what's next, anything surprising. */
function AddNoteInput({
  taskId,
  draft,
  onDraftChange: setDraft,
}: {
  taskId: string;
  draft: string;
  onDraftChange: (draft: string) => void;
}) {
  const { mutate: addNote, isPending } = useAddNote();
  return (
    <div className="relative">
      <Input
        aria-label="Add a handover note"
        size="sm"
        value={draft}
        disabled={isPending}
        placeholder="Add a handover note… (Enter to post)"
        onChange={(event) => setDraft(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
          event.preventDefault();
          const text = draft.trim();
          if (!text) return;
          addNote({ taskId, text }, { onSuccess: () => setDraft("") });
        }}
      />
      {isPending ? (
        <Spinner size="sm" tone="muted" className="absolute inset-y-0 end-2.5 my-auto" aria-label="Posting the note" />
      ) : null}
    </div>
  );
}

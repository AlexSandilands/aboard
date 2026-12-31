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
import { formatElapsedDurationLabel } from "~/lib/timestampFormat";
import { useAddNote } from "~/state/mutations";
import { cn } from "~/lib/utils";
import { useHoldsDraft } from "~/lib/drafts";
import { LinkedText } from "~/components/shared/LinkedText";
import { IN_LINE, OneRow } from "~/components/shared/OneRow";
import { describeEvent, type LogbookIcon } from "./logbook.logic";
import { stepIndexLabels } from "./plan.logic";
import { TaskSection } from "./TaskSection";
import { EditingControls } from "~/components/layout/OfflineBanner";

const ICON_CLASS = "size-3.5 text-faint-70";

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
  useHoldsDraft(draft.trim() !== "");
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
      actions={<span className="pe-1.5 text-xs text-muted-foreground tabular-nums">{task.events.length}</span>}
    >
      <EditingControls>
        <div className={cn(IN_LINE, "pt-1 pb-1.5")}>
          <AddNoteInput taskId={task.id} draft={draft} onDraftChange={setDraft} />
        </div>
      </EditingControls>
      <ol>
        {lines.map(({ event, line }) => (
          <li key={event.id}>
            <OneRow
              dense
              icon={ICONS[line.icon]}
              name={
                <span className="text-muted-foreground">
                  <span className="text-foreground/85">{actorTitle(event.actor)}</span>{" "}
                  <LinkedText>{line.text}</LinkedText>
                </span>
              }
              end={
                <time dateTime={event.at} title={new Date(event.at).toLocaleString()} className="tabular-nums">
                  {formatElapsedDurationLabel(event.at)}
                </time>
              }
            >
              {line.quote ? (
                <Markdown size="sm" taskLinks={taskLinks}>
                  {line.quote}
                </Markdown>
              ) : null}
            </OneRow>
          </li>
        ))}
        {lines.length === 0 ? (
          <li className={cn(IN_LINE, "py-1 text-xs text-muted-foreground")}>No entries yet.</li>
        ) : null}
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
        spellCheck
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

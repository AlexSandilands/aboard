// Made-up tasks drawn as task cards, for the card editor in Settings › Appearance. The board's own parts would look up
// projects, machines and runs that don't exist and act when clicked, so these are drawn from fixed data.
import type { StepStatus } from "@repo/contracts";
import {
  ArchiveIcon,
  ClockIcon,
  GitBranchIcon,
  GitMergeIcon,
  GitPullRequestArrowIcon,
  ImageIcon,
  LockIcon,
  StarIcon,
  TerminalIcon,
  WrenchIcon,
} from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { AttentionIcon } from "~/components/board/attention";
import { AutomationIcon } from "~/components/board/CardAutomation";
import { automationTone, type CardAutomationState } from "~/components/board/cardAutomation.logic";
import { type CardLayout, type CardPart, isOff } from "~/components/board/cardLayout.logic";
import { CardLines, type CardPartNodes } from "~/components/board/CardLines";
import { CHECKS, chipClassName, PrGroup } from "~/components/board/CardLinks";
import { type AtWork, keptParts, workingMark } from "~/components/board/agentWorking.logic";
import { cardSurfaceClassName } from "~/components/board/TaskCard";
import { ProgressLine } from "~/components/board/TaskProgress";
import { LabelChip } from "~/components/labels/LabelChip";
import { ProjectFavicon } from "~/components/project/ProjectFavicon";
import { machineTone } from "~/components/sessions/machineTone";
import { HarnessIcon, T3Icon } from "~/components/sessions/SessionParts";
import { IconWithStatus, SailTile, WorkingMark } from "~/components/sessions/WorkingTile";
import { dueStateClassName } from "~/components/task/dueDate.logic";
import { Badge } from "~/components/ui/badge";
import { Spinner } from "~/components/ui/spinner";
import { cn } from "~/lib/utils";
import { useAppearance } from "~/state/ui";

export interface ExampleTask {
  number: number;
  title: string;
  time: string;
  machine?: { letter: string; color: number };
  ticket?: string;
  project?: string;
  manual?: boolean;
  resolution?: string;
  branch?: string;
  review?: { label: string; variant: ComponentProps<typeof Badge>["variant"] };
  sail?: "working" | "queued";
  archived?: boolean;
  importing?: boolean;
  screenshots?: number;
  blocked?: boolean;
  attention?: "error" | "warning";
  due?: { label: string; state: Parameters<typeof dueStateClassName>[0] };
  star?: boolean;
  done?: boolean;
  labels?: string[];
  waits?: string;
  steps?: StepStatus[];
  currentStep?: string;
  pr?: { number: number; dot: string; action?: "merge" | "fix" };
  /** Its dot, or null for the spinner of one with an agent at work in it. */
  thread?: { from: "t3" | "claude-code"; dot: string | null };
  /** Whether Sail starts it and whether it merges by itself, on a task that has these settings. */
  automation?: CardAutomationState;
  handoff?: boolean;
}

const iconButton =
  "-my-1 inline-flex size-6 shrink-0 items-center justify-center text-muted-foreground [&_svg]:size-3.5";
const quiet = "flex shrink-0 items-center gap-1 text-muted-foreground";

function PrAction({ action }: { action: "merge" | "fix" }) {
  const showMerge = useAppearance((s) => s.mergeOnCards);
  // As on the board, which leaves Merge off until it is switched on.
  if (action === "merge" && !showMerge) return null;
  const Icon = action === "merge" ? GitMergeIcon : WrenchIcon;
  return (
    <span className={cn(chipClassName, "text-primary")}>
      <Icon className="size-3.5" />
    </span>
  );
}

function Number({ task: { machine, number } }: { task: ExampleTask }) {
  if (!machine) return <span className="shrink-0 font-mono tabular-nums text-faint-70">#{number}</span>;
  const tone = machineTone(machine.color);
  return (
    <span
      style={tone.style}
      className={cn(
        "relative inline-flex h-4.5 shrink-0 items-center gap-0.5 rounded-[5px] px-1 font-mono text-xs tabular-nums text-foreground/80",
        tone.fill,
      )}
    >
      <b className={cn("font-bold", tone.ink)}>{machine.letter}</b>
      {number}
    </span>
  );
}

/** How each part looks on a task, and nothing for one it has no use for. */
const DRAW: Record<CardPart, (task: ExampleTask) => ReactNode> = {
  number: (task) => <Number task={task} />,
  ticket: ({ ticket }) =>
    ticket && (
      <Badge variant="outline" size="sm">
        {ticket}
      </Badge>
    ),
  project: ({ project }) =>
    project && (
      <span className="flex max-w-28 min-w-0 items-center gap-1 rounded-md border border-border/60 px-1 text-2xs text-muted-foreground">
        <ProjectFavicon title={project} icon={null} className="size-3 shrink-0" />
        <span className="truncate">{project}</span>
      </span>
    ),
  manual: ({ manual }) =>
    manual && (
      <Badge variant="outline" size="sm">
        Manual
      </Badge>
    ),
  resolution: ({ resolution }) => resolution && <span className={cn(chipClassName, "font-normal")}>{resolution}</span>,
  branch: ({ branch }) =>
    branch && (
      <Badge variant="info" size="sm">
        <GitBranchIcon />
        {branch}
      </Badge>
    ),
  review: ({ review }) =>
    review && (
      <Badge variant={review.variant} size="sm">
        {review.label}
      </Badge>
    ),
  sail: ({ sail }) => sail && <SailTile state={sail} />,
  archived: ({ archived }) =>
    archived && (
      <Badge variant="secondary" size="sm">
        Archived
      </Badge>
    ),
  import: ({ importing }) =>
    importing && (
      <span className={quiet}>
        <Spinner size="xs" aria-hidden role="presentation" />
        Importing
      </span>
    ),
  screenshots: ({ screenshots }) =>
    screenshots && (
      <span className={cn(quiet, "gap-0.5 text-2xs tabular-nums")}>
        <ImageIcon className="size-3.5" />
        {screenshots}
      </span>
    ),
  blocked: ({ blocked }) => blocked && <LockIcon className="size-3.5 shrink-0 text-muted-foreground" />,
  attention: ({ attention }) => attention && <AttentionIcon severity={attention} />,
  due: ({ due }) =>
    due && (
      <span
        className={cn(
          "shrink-0 text-2xs tabular-nums",
          dueStateClassName(due.state),
          due.state !== "later" && "font-medium",
        )}
      >
        {due.label}
      </span>
    ),
  time: ({ time }) => <span className="shrink-0 text-secondary-label tabular-nums">{time}</span>,
  star: ({ star }) => (
    <span className={cn(iconButton, star ? "text-warning" : "opacity-0 group-hover/card:opacity-100")}>
      <StarIcon className={cn(star && "fill-current")} />
    </span>
  ),
  archive: ({ done }) =>
    done && (
      <span className={cn(iconButton, "-me-1")}>
        <ArchiveIcon />
      </span>
    ),
  labels: ({ labels }) =>
    labels && (
      <span className="flex min-w-0 items-center gap-1 overflow-hidden">
        {labels.map((label) => (
          <LabelChip key={label} label={label} colors={{}} className="max-w-28" />
        ))}
      </span>
    ),
  machine: ({ waits }) =>
    waits && (
      <span className="flex min-w-0 items-center gap-1 text-2xs text-muted-foreground">
        <ClockIcon className="size-3 shrink-0" />
        <span className="truncate">{waits}</span>
      </span>
    ),
  progress: ({ steps, currentStep }) =>
    steps && (
      <ProgressLine
        steps={steps}
        done={steps.filter((step) => step === "done").length}
        total={steps.length}
        step={currentStep}
      />
    ),
  prs: ({ pr }) =>
    pr && (
      <PrGroup
        chip={
          <span className={chipClassName}>
            <GitPullRequestArrowIcon className="size-3.5 shrink-0 text-success-foreground dark:text-emerald-300/90" />
            <span className="tabular-nums">#{pr.number}</span>
            <span className={cn("size-1.5 shrink-0 rounded-full", pr.dot)} />
          </span>
        }
        action={pr.action ? <PrAction action={pr.action} /> : null}
      />
    ),
  thread: ({ thread }) =>
    thread && (
      <span className={chipClassName}>
        <IconWithStatus look={{ dotClass: thread.dot }}>
          {thread.from === "t3" ? <T3Icon /> : <HarnessIcon harness={thread.from} />}
        </IconWithStatus>
      </span>
    ),
  automation: ({ automation }) =>
    automation && (
      <span className={cn(chipClassName, automationTone(automation))}>
        <AutomationIcon state={automation} />
      </span>
    ),
  handoff: ({ handoff }) =>
    handoff && (
      <span className={chipClassName}>
        <TerminalIcon className="size-3.5" />
      </span>
    ),
};

/** The card that is edited: every part at once, which no real task has. */
const EVERYTHING: ExampleTask = {
  number: 128,
  title: "Let customers save a basket and come back to it on another device",
  time: "3h",
  machine: { letter: "E", color: 250 },
  ticket: "SHOP-412",
  project: "Web shop",
  manual: true,
  resolution: "Duplicate of #97",
  branch: "on epic branch",
  review: { label: "Review 2/3", variant: "info" },
  sail: "working",
  archived: true,
  importing: true,
  screenshots: 4,
  blocked: true,
  attention: "warning",
  due: { label: "Jan 14", state: "later" },
  star: true,
  done: true,
  labels: ["checkout", "ui", "backend"],
  waits: "Waiting for Engine",
  steps: ["done", "done", "done", "in_progress", "todo", "todo"],
  currentStep: "Merge the two baskets on sign-in",
  pr: { number: 341, dot: CHECKS.passing.dot, action: "merge" },
  thread: { from: "t3", dot: null },
  automation: { starts: true, merges: true },
  handoff: true,
};
export const EVERYTHING_TITLE = EVERYTHING.title;
export const drawEverything = (part: CardPart): ReactNode => DRAW[part](EVERYTHING);
/** What stays when the pull requests are taken off. */
export const drawPrAction = (): ReactNode => <PrAction action="fix" />;

/** A task well under way, for the button that opens the editor. */
export const BUSY_TASK: ExampleTask = {
  number: 128,
  title: "Let customers save a basket and come back to it on another device",
  time: "3h",
  machine: { letter: "E", color: 250 },
  ticket: "SHOP-412",
  review: { label: "Review 2/3", variant: "info" },
  due: { label: "Jan 14", state: "later" },
  star: true,
  labels: ["checkout", "ui", "backend"],
  steps: ["done", "done", "done", "in_progress", "todo", "todo"],
  currentStep: "Merge the two baskets on sign-in",
  pr: { number: 341, dot: CHECKS.passing.dot, action: "merge" },
  thread: { from: "t3", dot: null },
  automation: { starts: true, merges: true },
  handoff: true,
};

export const EXAMPLE_BOARD: ReadonlyArray<{
  column: string;
  cards: ReadonlyArray<{ note: string; task: ExampleTask }>;
}> = [
  {
    column: "Planned",
    cards: [
      {
        note: "A plain task",
        task: {
          number: 131,
          title: "Show delivery times on the product page",
          time: "2d",
          labels: ["ui"],
          steps: ["todo", "todo", "todo", "todo"],
          currentStep: "Read the times from the carrier",
          automation: { starts: true, merges: false },
          handoff: true,
        },
      },
      { note: "Almost nothing on it", task: { number: 136, title: "Tidy up the footer links", time: "5d" } },
    ],
  },
  {
    column: "In Progress",
    cards: [
      {
        note: "A lot at once",
        task: {
          ...BUSY_TASK,
          sail: "working",
          blocked: true,
          due: { label: "Today", state: "today" },
          pr: { number: 341, dot: CHECKS.failing.dot, action: "fix" },
        },
      },
      {
        note: "Needs you",
        task: {
          number: 124,
          title: "Refund an order in part",
          time: "12m",
          machine: { letter: "B", color: 150 },
          ticket: "SHOP-398",
          attention: "error",
          labels: ["payments", "backend"],
          // Over six, where the bar gets wider.
          steps: ["done", "done", "done", "blocked", "todo", "todo", "todo", "todo"],
          currentStep: "Work out the tax on part of a line",
          thread: { from: "claude-code", dot: "bg-warning" },
          automation: { starts: false, merges: false },
          handoff: true,
        },
      },
    ],
  },
  {
    column: "Review",
    cards: [
      {
        note: "Ready to merge",
        task: {
          number: 119,
          title: "Remember the chosen currency",
          time: "1h",
          machine: { letter: "E", color: 250 },
          review: { label: "Review clean", variant: "success" },
          screenshots: 3,
          labels: ["ui", "settings"],
          steps: ["done", "done", "done", "done", "done"],
          pr: { number: 338, dot: CHECKS.passing.dot, action: "merge" },
          thread: { from: "t3", dot: "bg-success" },
          automation: { starts: false, merges: true },
          handoff: true,
        },
      },
      {
        note: "A to-do for a person",
        task: {
          number: 117,
          title: "Sign the new card processing contract",
          time: "4d",
          manual: true,
          due: { label: "Dec 22", state: "overdue" },
          blocked: true,
        },
      },
    ],
  },
];

const linkBase = { id: "example", taskId: "example", label: null, url: "", syncedAt: null, createdAt: "" };
const EXAMPLE_LINKS: Record<NonNullable<ExampleTask["thread"]>["from"], NonNullable<AtWork["link"]>> = {
  t3: { ...linkBase, kind: "t3_thread", ref: { environmentId: "", threadId: "" }, snapshot: null },
  "claude-code": {
    ...linkBase,
    kind: "agent_session",
    ref: { harness: "claude-code", sessionId: "", cwd: "" },
    snapshot: null,
  },
};

/** A made-up task as its card on the board, drawn from the layout by the same code. */
export function ExampleCard({ task, layout }: { task: ExampleTask; layout: CardLayout }) {
  const showMerge = useAppearance((s) => s.mergeOnCards);
  const parts: CardPartNodes = {};
  for (const [part, draw] of Object.entries(DRAW) as Array<[CardPart, (typeof DRAW)[CardPart]]>)
    parts[part] = draw(task);
  const action = task.pr?.action === "merge" && !showMerge ? undefined : task.pr?.action;
  const badge = isOff(layout, "thread") || !task.thread ? null : { dotClass: task.thread.dot };
  const atWork: AtWork = {
    link: task.thread?.dot === null ? EXAMPLE_LINKS[task.thread.from] : null,
    sail: task.sail === "working",
  };
  const mark = workingMark(atWork, badge, isOff(layout, "sail"));
  if (mark) {
    parts.number = (
      <span className="flex items-center gap-1.5">
        {parts.number}
        <WorkingMark by={mark} />
      </span>
    );
  }
  if (isOff(layout, "prs")) parts.prs = action && <PrAction action={action} />;
  return (
    <div className={cn(cardSurfaceClassName, "group/card bg-card-faint-40")}>
      <CardLines layout={layout} title={task.title} parts={parts} kept={keptParts(atWork, badge)} />
    </div>
  );
}

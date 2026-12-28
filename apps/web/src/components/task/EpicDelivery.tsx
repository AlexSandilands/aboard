import {
  taskLabel,
  awaitingBranchMerge,
  epicBranchName,
  startedEpicTasks,
  type EpicDelivery,
  type TaskSummary,
} from "@repo/contracts";
import { GitBranchIcon } from "lucide-react";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";
import { useMarkEpicMerged, useSetEpicDelivery } from "~/state/mutations";
import { useBoardSelect, useFollowupCodeBranch, useIntegrationsStatus } from "~/state/queries";
import { TargetBranchPicker } from "./TargetBranchPicker";

type EpicLike = Pick<
  TaskSummary,
  "id" | "projectId" | "number" | "title" | "kind" | "delivery" | "integrationBranch" | "archivedAt" | "resolution"
> &
  Partial<
    Pick<TaskSummary, "integrationBranchAdopted" | "integrationMerge" | "rollup" | "links" | "projectTargetBranch">
  >;

const OPTIONS: ReadonlyArray<{ value: EpicDelivery; label: string }> = [
  { value: "main", label: "Pull requests to main" },
  { value: "integration", label: "Integration branch" },
];

/** What the delivery means for the epic, in a line. */
export function deliveryDescription(
  epic: Pick<EpicLike, "integrationBranch"> & Partial<Pick<EpicLike, "projectTargetBranch">>,
): string {
  const own = "A task with a target branch of its own goes there instead.";
  return epic.integrationBranch
    ? `Tasks start from ${epic.integrationBranch} and open their pull requests against it. Sail's Merge ready PRs merges them there; you merge the epic's pull request into main. ${own}`
    : `Each task opens a pull request to ${epic.projectTargetBranch ?? "the default branch"}, and you merge it. ${own}`;
}

/**
 * Whether the board can make an epic's branch, or look for one: that is done on GitHub, so only while it is signed in
 * there, with its GitHub App or this computer's `gh`. Null while the answer is still on its way.
 */
function useCanMakeBranch(): boolean | null {
  const status = useIntegrationsStatus();
  const github = status.data?.gitHosts.find((h) => h.kind === "github");
  return status.data ? github?.authenticated === true : null;
}

/**
 * How the epic's tasks are delivered: pull requests to main, or an integration branch. Switching to the integration
 * branch makes one on GitHub (`epic/<n>-<slug>`), unless a branch that exists already is picked, which is used as it is.
 * Going back, or to another branch, is refused once a task has started.
 */
export function EpicDeliveryControl({ epic }: { epic: EpicLike }) {
  const set = useSetEpicDelivery(epic.id);
  const children = useBoardSelect((board) => board.tasks.filter((t) => t.parent?.id === epic.id));
  const ready = useCanMakeBranch();
  const started = startedEpicTasks(children ?? []);
  // Nothing is pressed until someone chooses, so choosing main is saved too (and agents stop asking).
  const value: EpicDelivery | null = epic.integrationBranch ? "integration" : epic.delivery;
  const locked = value === "integration" && started.length > 0;
  return (
    <div className="flex flex-col gap-1.5">
      <h3 className="text-sm font-medium">Delivery</h3>
      <ToggleGroup
        aria-label={`Delivery of epic ${taskLabel(epic)}`}
        disabled={set.isPending || locked}
        value={value ? [value] : []}
        onValueChange={(next) => {
          const delivery = next[0];
          if ((delivery === "main" || delivery === "integration") && delivery !== value) set.mutate({ delivery });
        }}
      >
        {OPTIONS.map((option) => (
          <Toggle
            key={option.value}
            value={option.value}
            disabled={option.value === "integration" && value !== "integration" && ready !== true}
          >
            {option.label}
          </Toggle>
        ))}
      </ToggleGroup>
      {ready === true || epic.integrationBranch ? (
        <TargetBranchPicker
          projectId={epic.projectId}
          // Nothing is picked while the tasks go to main, so a new branch can be picked here too.
          value={epic.integrationBranch ? (epic.integrationBranchAdopted ? epic.integrationBranch : null) : undefined}
          inherit={{
            label: "New branch",
            detail: (!epic.integrationBranchAdopted && epic.integrationBranch) || epicBranchName(epic),
          }}
          ariaLabel={epic.integrationBranch ? `The epic's branch: ${epic.integrationBranch}` : "Use an existing branch"}
          className="w-auto max-w-full self-start"
          busy={set.isPending && set.variables.delivery === "integration"}
          disabled={set.isPending || locked}
          noDefault="Choose Pull requests to main instead"
          footer="A branch that exists is used as it is, and the board never deletes it."
          onPick={(branch) => set.mutate({ delivery: "integration", branch })}
        >
          {epic.integrationBranch ?? "Use an existing branch"}
        </TargetBranchPicker>
      ) : null}
      <p className="text-2xs text-muted-foreground">
        {!set.isPending
          ? deliveryDescription(epic)
          : set.variables.delivery !== "integration"
            ? "Saving…"
            : set.variables.branch
              ? `Looking for ${set.variables.branch} on GitHub…`
              : `Making ${epicBranchName(epic)} on GitHub…`}
      </p>
      {ready === false && value !== "integration" ? (
        <p className="text-2xs text-muted-foreground">
          An integration branch is made or found on GitHub, which this server isn&apos;t signed in to: Settings says
          how, under Source control &amp; issues › GitHub.
        </p>
      ) : null}
      {locked ? (
        <p className="text-2xs text-muted-foreground">
          <StartedTasks tasks={started} /> already started from the branch, so the epic finishes through it.
        </p>
      ) : null}
      <EpicMergeStatus epic={epic} />
    </div>
  );
}

/** "9 tasks", with their numbers in a popover that opens on hover, and on a tap, click or Enter. */
function StartedTasks({ tasks }: { tasks: ReadonlyArray<Pick<TaskSummary, "number">> }) {
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        delay={200}
        className="cursor-help rounded-sm underline decoration-dotted underline-offset-2 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      >
        {tasks.length} {tasks.length === 1 ? "task" : "tasks"}
      </PopoverTrigger>
      <PopoverPopup side="top" tooltipStyle className="max-w-64">
        {/* A tooltip-style popup clips what is taller than the window, so the list scrolls itself. Opened with Enter it
            takes the focus, which the arrow keys scroll it from. */}
        <div
          role="group"
          aria-label="Tasks already started"
          // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- keyboard users scroll a long list from here
          tabIndex={0}
          className="max-h-[min(10rem,calc(var(--available-height)-0.75rem))] overflow-y-auto rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {tasks
            .toSorted((a, b) => a.number - b.number)
            .map((t) => taskLabel(t))
            .join(", ")}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

/** The epic is waiting for its branch to merge into main: all its tasks are done and the merge isn't seen yet. */
const isWaitingForMerge = (epic: EpicLike): boolean =>
  awaitingBranchMerge({
    integrationMerge: epic.integrationMerge ?? null,
    rollup: epic.rollup ?? null,
    resolution: epic.resolution,
  });

/**
 * Where an integration epic stands on merging into main: it is Done once its tasks are and its branch has merged,
 * which the board sees from the epic's PR from the branch. When there is no such PR to watch, it can be marked merged.
 */
function EpicMergeStatus({ epic }: { epic: EpicLike }) {
  const mark = useMarkEpicMerged(epic.id);
  const merge = epic.integrationMerge;
  if (!epic.integrationBranch || !merge) return null;
  const pr = merge.pr;
  const url = pr
    ? epic.links?.find((l) => l.kind === "pr" && l.ref?.number === pr.number && l.ref.repo === pr.repo)?.url
    : null;
  const prLabel = pr ? `PR #${pr.number}` : null;
  const prNode = prLabel ? (
    url ? (
      <a href={url} target="_blank" rel="noreferrer" className="underline underline-offset-2">
        {prLabel}
      </a>
    ) : (
      prLabel
    )
  ) : null;
  if (merge.merged) {
    return (
      <p className="text-2xs text-muted-foreground">
        {merge.by === "pr" ? <>Merged into main ({prNode}).</> : "Marked merged into main."}
      </p>
    );
  }
  // Closed without merging: the branch was left as it is, so there is nothing to wait for or mark.
  if (epic.resolution) {
    return <p className="text-2xs text-muted-foreground">Closed; {epic.integrationBranch} was left unmerged.</p>;
  }
  if (!isWaitingForMerge(epic)) {
    return (
      <p className="text-2xs text-muted-foreground">
        Done once its tasks are done and {epic.integrationBranch} has merged into main.
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-1.5">
      <p className="text-2xs text-muted-foreground">
        All tasks are done.{" "}
        {prNode ? (
          <>Waiting for {prNode} to merge into main.</>
        ) : (
          "Waiting for the branch to merge into main; link its pull request on the epic so the board sees it."
        )}
      </p>
      <Button
        size="xs"
        variant="outline"
        className="self-start"
        busy={mark.isPending}
        onClick={() => mark.mutate(undefined)}
      >
        Mark merged into main
      </Button>
    </div>
  );
}

/**
 * The board's mark on an epic that delivers through an integration branch: nothing for one delivering to main, or once
 * the branch has merged there (the panel's button still says so). The tooltip names the branch; a click opens the same delivery popover as the panel's button.
 */
export function EpicBranchBadge({
  epic,
  className,
  compact = false,
}: {
  epic: EpicLike;
  className?: string;
  /** Short text for a narrow header: "awaiting merge", with the whole sentence in the tooltip. */
  compact?: boolean;
}) {
  if (epic.kind !== "epic" || epic.archivedAt !== null || !epic.integrationBranch) return null;
  if (epic.integrationMerge?.merged) return null;
  const waiting = isWaitingForMerge(epic);
  const label = waiting
    ? `Waiting for ${epic.integrationBranch} to merge into main`
    : `Delivery: integration branch ${epic.integrationBranch}`;
  return (
    <Popover>
      <Tooltip>
        <TooltipTrigger
          render={
            <PopoverTrigger
              render={
                <Badge
                  variant={waiting ? "warning" : "info"}
                  size="sm"
                  render={<button type="button" aria-label={label} />}
                  className={cn(
                    "min-w-8 shrink justify-start",
                    // Phones draw badges larger, which the narrow header has no room for.
                    compact && "text-[.625rem] [&_svg:not([class*='size-'])]:size-3",
                    className,
                  )}
                />
              }
            />
          }
        >
          <GitBranchIcon aria-hidden />
          <span className="min-w-0 truncate leading-4">
            {waiting ? (compact ? "awaiting merge" : "waiting for merge into main") : "integration"}
          </span>
        </TooltipTrigger>
        <TooltipPopup>{waiting ? label : epic.integrationBranch}</TooltipPopup>
      </Tooltip>
      <PopoverPopup align="end" width="lg" padding="compact">
        <EpicDeliveryControl epic={epic} />
      </PopoverPopup>
    </Popover>
  );
}

/** The panel's Delivery button, next to the epic's Sail button: the branch icon, lit while it has one. */
export function EpicDeliveryButton({ epic, className }: { epic: EpicLike; className?: string }) {
  if (epic.kind !== "epic" || epic.archivedAt !== null) return null;
  const label = epic.integrationBranch
    ? `Delivery: integration branch ${epic.integrationBranch}`
    : "Delivery: pull requests to main";
  return (
    <Popover>
      <Tooltip>
        <TooltipTrigger
          render={
            <PopoverTrigger
              aria-label={label}
              className={cn(
                "inline-flex size-5.5 shrink-0 cursor-pointer items-center justify-center rounded-full border outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                epic.integrationBranch
                  ? "border-info/40 bg-info/10 text-info-foreground"
                  : "border-border text-muted-foreground hover:text-foreground",
                className,
              )}
            />
          }
        >
          <GitBranchIcon aria-hidden className="size-3" />
        </TooltipTrigger>
        <TooltipPopup>{label}</TooltipPopup>
      </Tooltip>
      <PopoverPopup align="end" width="lg" padding="compact">
        <EpicDeliveryControl epic={epic} />
      </PopoverPopup>
    </Popover>
  );
}

/**
 * On a Done task whose work merged into its epic's branch, or into a target branch of its own, while that branch hasn't
 * merged into the default one yet: the task's own work is finished (so it stays Done), but its code isn't there. Gone
 * once the branch merges.
 */
export function OnBranchChip({
  task,
  className,
}: {
  task: Parameters<typeof useFollowupCodeBranch>[0];
  className?: string;
}) {
  const branch = useFollowupCodeBranch(task);
  if (!branch) return null;
  const epic = branch === task.integrationBranch;
  const label = epic
    ? `Merged into ${branch}, the epic's branch, which isn't on main yet`
    : `Merged into ${branch}, its target branch, which hasn't merged into the default branch since`;
  return (
    <Tooltip>
      <TooltipTrigger
        render={<Badge variant="info" size="sm" aria-label={label} className={cn("shrink-0", className)} />}
      >
        <GitBranchIcon aria-hidden />
        {epic ? "on epic branch" : <span className="max-w-32 truncate">{`on ${branch}`}</span>}
      </TooltipTrigger>
      <TooltipPopup>{label}</TooltipPopup>
    </Tooltip>
  );
}

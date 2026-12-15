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
import { useBoard, useFollowupEpicBranch, useInCloud, useIntegrationsStatus } from "~/state/queries";

type EpicLike = Pick<
  TaskSummary,
  "id" | "number" | "title" | "kind" | "delivery" | "integrationBranch" | "archivedAt" | "resolution"
> &
  Partial<Pick<TaskSummary, "integrationMerge" | "rollup" | "links">>;

const OPTIONS: ReadonlyArray<{ value: EpicDelivery; label: string }> = [
  { value: "main", label: "Pull requests to main" },
  { value: "integration", label: "Integration branch" },
];

/** What the delivery means for the epic, in a line. */
export function deliveryDescription(epic: EpicLike): string {
  return epic.integrationBranch
    ? `Tasks start from ${epic.integrationBranch} and open their pull requests against it. Sail's Merge ready PRs merges them there; you merge the epic's pull request into main.`
    : "Each task opens a pull request to the default branch, and you merge it.";
}

/**
 * Whether this board can make an epic's branch: a board on a computer pushes it with git; one in the cloud makes it on
 * GitHub with its GitHub App, so only once that is connected. Null while the cloud's answer is still on its way.
 */
function useCanMakeBranch(): { inCloud: boolean; ready: boolean | null } {
  const inCloud = useInCloud();
  const status = useIntegrationsStatus(inCloud);
  if (!inCloud) return { inCloud, ready: true };
  const github = status.data?.gitHosts.find((h) => h.kind === "github");
  return { inCloud, ready: status.data ? github?.authenticated === true : null };
}

/**
 * How the epic's tasks are delivered: pull requests to main, or an integration branch of the epic's own. Switching to
 * the integration branch makes it on origin (`epic/<n>-<slug>`), or on GitHub with a cloud board's app; going back is
 * refused once a task has started.
 */
export function EpicDeliveryControl({ epic }: { epic: EpicLike }) {
  const set = useSetEpicDelivery(epic.id);
  const board = useBoard();
  const { inCloud, ready } = useCanMakeBranch();
  const started = startedEpicTasks((board.data?.tasks ?? []).filter((t) => t.parent?.id === epic.id));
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
          if ((delivery === "main" || delivery === "integration") && delivery !== value) set.mutate(delivery);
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
      <p className="text-2xs text-muted-foreground">
        {set.isPending && set.variables === "integration"
          ? `Making ${epicBranchName(epic)} on ${inCloud ? "GitHub" : "origin"}…`
          : deliveryDescription(epic)}
      </p>
      {ready === false && value !== "integration" ? (
        <p className="text-2xs text-muted-foreground">
          An integration branch is made on GitHub with this server&apos;s GitHub App: connect GitHub in Settings, under
          Integrations › GitHub.
        </p>
      ) : null}
      {locked ? (
        <p className="text-2xs text-muted-foreground">
          {started.map((t) => taskLabel(t)).join(", ")} already started from the branch, so the epic finishes through
          it.
        </p>
      ) : null}
      <EpicMergeStatus epic={epic} />
    </div>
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
        disabled={mark.isPending}
        onClick={() => mark.mutate(undefined)}
      >
        Mark merged into main
      </Button>
    </div>
  );
}

/**
 * The board's mark on an epic that delivers through an integration branch (nothing for one delivering to main). The
 * tooltip names the branch; a click opens the same delivery popover as the panel's button.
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
                  className={cn("shrink-0", className)}
                />
              }
            />
          }
        >
          <GitBranchIcon aria-hidden />
          {waiting ? (compact ? "awaiting merge" : "waiting for merge into main") : "integration"}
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
 * On a Done task whose work merged into its epic's integration branch while that branch hasn't merged into main yet:
 * the task's own work is finished (so it stays Done), but its code isn't on main. Gone once the epic merges.
 */
export function OnEpicBranchChip({
  task,
  className,
}: {
  task: Pick<TaskSummary, "kind" | "status" | "resolution" | "integrationBranch" | "parent">;
  className?: string;
}) {
  const branch = useFollowupEpicBranch(task);
  if (!branch) return null;
  const label = `Merged into ${branch}, the epic's branch, which isn't on main yet`;
  return (
    <Tooltip>
      <TooltipTrigger
        render={<Badge variant="info" size="sm" aria-label={label} className={cn("shrink-0", className)} />}
      >
        <GitBranchIcon aria-hidden />
        on epic branch
      </TooltipTrigger>
      <TooltipPopup>{label}</TooltipPopup>
    </Tooltip>
  );
}

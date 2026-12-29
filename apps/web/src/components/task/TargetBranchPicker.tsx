import type { TaskDetail } from "@repo/contracts";
import { GitBranchIcon, SearchIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { SelectButton } from "~/components/ui/select";
import { Spinner } from "~/components/ui/spinner";
import { useDebouncedValue } from "~/hooks/useDebouncedValue";
import { useUpdateTask } from "~/state/mutations";
import { useBoardProject, useProjectBranches } from "~/state/queries";
import { cn } from "~/lib/utils";
import { QUIET_CONTROL, SettingRow, valueInk } from "~/components/shared/OneRow";
import {
  branchChoices,
  DEFAULT_BRANCH_LABEL,
  followedTarget,
  prElsewhere,
  targetGone,
  targetLabel,
} from "./targetBranch.logic";

const TYPING_MS = 250;

/**
 * Picks a branch that exists on the project's repository, searched on GitHub as there may be more than one answer
 * holds. The first choice, null, is what applies with none picked. The server checks the branch again as it is set.
 */
export function TargetBranchPicker({
  projectId,
  value,
  inherit,
  children,
  ariaLabel,
  disabled = false,
  busy = false,
  size = "xs",
  className,
  align = "start",
  noDefault,
  footer,
  onPick,
}: {
  projectId: string;
  /** The branch picked; null for the first choice, undefined while neither is. */
  value: string | null | undefined;
  inherit: { label: string; detail: string };
  /** The button's text. */
  children: ReactNode;
  ariaLabel: string;
  disabled?: boolean;
  /** While a pick is checked on GitHub, which can refuse it: the button spins and shows the branch from before. */
  busy?: boolean;
  size?: "xs" | "sm";
  className?: string;
  align?: "start" | "end";
  /** Why the repository's default branch can't be picked here, if it can't. */
  noDefault?: string;
  footer?: ReactNode;
  onPick: (branch: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const searched = useDebouncedValue(query.trim(), TYPING_MS);
  const branches = useProjectBranches(projectId, searched, open);
  const typed = query.trim();
  const rows = branches.data
    ? branchChoices(branches.data, query, { chosen: value ?? null, ...(noDefault ? { noDefault } : {}) })
    : [];
  const searching = branches.isFetching || typed !== searched;
  const pick = (branch: string | null) => {
    setOpen(false);
    if (branch !== value) onPick(branch);
  };
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) setQuery("");
      }}
    >
      <PopoverTrigger
        render={
          <SelectButton
            size={size}
            className={className}
            aria-label={ariaLabel}
            aria-busy={busy || undefined}
            disabled={disabled || busy}
          />
        }
      >
        {busy ? (
          <span className="flex min-w-0 items-center gap-1.5">
            <Spinner size="xs" className="shrink-0" />
            <span className="truncate">{children}</span>
          </span>
        ) : (
          children
        )}
      </PopoverTrigger>
      <PopoverPopup align={align} padding="none" className="before:hidden">
        <div className="flex max-h-96 w-screen max-w-80 flex-col overflow-hidden p-1.5">
          <label className="mx-1 mb-1 flex items-center gap-2 border-b border-border px-1 pb-2 text-sm focus-within:border-primary">
            <SearchIcon aria-hidden className="size-4 text-muted-foreground" />
            <input
              autoFocus
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              spellCheck={false}
              placeholder="Search branches..."
              aria-label="Search branches"
              className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted-foreground"
            />
            {searching ? <Spinner size="xs" /> : null}
          </label>
          <div className="min-h-0 flex-1 overflow-y-auto">
            {typed ? null : (
              <ChoiceRow selected={value === null} badge={inherit.detail} onClick={() => pick(null)}>
                {inherit.label}
              </ChoiceRow>
            )}
            {rows.map((row) => (
              <ChoiceRow
                key={row.name}
                selected={row.name === value}
                badge={row.badge}
                disabledReason={row.disabledReason}
                onClick={() => pick(row.name)}
              >
                {row.name}
              </ChoiceRow>
            ))}
            {branches.error ? (
              <p role="alert" className="px-2 py-4 text-xs wrap-anywhere text-destructive-foreground">
                {branches.error.message}
              </p>
            ) : rows.length > 0 ? null : searching ? (
              <p className="px-2 py-4 text-center text-xs text-muted-foreground">Asking GitHub…</p>
            ) : (
              <p className="px-2 py-4 text-center text-xs wrap-anywhere text-muted-foreground">
                {typed
                  ? `No branch on GitHub has “${typed}” in its name. Push it first; the board only makes epics' branches.`
                  : "The repository has no branches yet."}
              </p>
            )}
            {branches.data?.more && !searching ? (
              <p className="px-2 py-1.5 text-xs text-muted-foreground">There are more. Search to find one.</p>
            ) : null}
          </div>
          {footer ? (
            <p className="border-t border-border/70 px-2 pt-2 pb-1 text-xs leading-snug text-muted-foreground">
              {footer}
            </p>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

function ChoiceRow({
  selected,
  badge,
  disabledReason = null,
  onClick,
  children,
}: {
  selected: boolean;
  badge: string | null;
  disabledReason?: string | null;
  onClick: () => void;
  children: string;
}) {
  return (
    <button
      type="button"
      disabled={disabledReason !== null}
      title={disabledReason ?? children}
      aria-current={selected || undefined}
      onClick={onClick}
      className="flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-sm outline-none hover:bg-accent focus-visible:bg-accent disabled:cursor-not-allowed disabled:opacity-45 aria-current:bg-accent/60"
    >
      <span className="min-w-0 truncate">{children}</span>
      {badge ? <span className="max-w-1/2 shrink-0 truncate text-xs text-muted-foreground/70">{badge}</span> : null}
    </button>
  );
}

/**
 * The task's target branch: where it starts from, what its reviewers compare with and where it goes
 * (docs/features/github-prs.md#target-branches). Only for a project with a repository, the one place branches are.
 */
export function TargetBranchField({ task }: { task: TaskDetail }) {
  const { mutate: updateTask, isPending } = useUpdateTask({ errorTitle: "Couldn't set the target branch" });
  const project = useBoardProject(task.projectId);
  if (task.kind === "epic" || task.manual || (!project?.repository && !task.targetBranch)) return null;
  const { branch, from } = targetLabel(task);
  const elsewhere = prElsewhere(task);
  const gone = targetGone(task);
  const started = task.status === "in_progress" || task.status === "review";
  return (
    <>
      <SettingRow
        name="Target branch"
        info="The branch this task starts from, is reviewed against and opens its pull request into"
        // "Default branch" is the repository's: only a branch from elsewhere needs its source said.
        detail={branch === DEFAULT_BRANCH_LABEL ? null : from}
      >
        <TargetBranchPicker
          projectId={task.projectId}
          value={task.targetBranch ?? null}
          inherit={followedTarget(task)}
          ariaLabel={`Target branch: ${branch}, ${from}`}
          className={cn(QUIET_CONTROL, valueInk(!!task.targetBranch))}
          busy={isPending}
          disabled={task.status === "done" || task.archivedAt !== null}
          footer={
            started ? "This task has started. Changing its target doesn't move its branch or its pull request." : null
          }
          onPick={(targetBranch) => updateTask({ id: task.id, targetBranch })}
        >
          <span className="flex min-w-0 items-center gap-1.5">
            {isPending ? null : <GitBranchIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />}
            <span className="truncate">{branch}</span>
          </span>
        </TargetBranchPicker>
      </SettingRow>
      {gone ? (
        <p className="ps-6 pb-1.5 text-xs wrap-anywhere text-warning-foreground">
          {gone} was deleted on GitHub. Pick another branch, or push it again.
        </p>
      ) : elsewhere ? (
        <p className="ps-6 pb-1.5 text-xs wrap-anywhere text-warning-foreground">
          PR #{elsewhere.number} goes into {elsewhere.base}, not {elsewhere.target}. Sail won&apos;t merge it until its
          base is changed on GitHub.
        </p>
      ) : null}
    </>
  );
}

import {
  checksWaitText,
  prMergeAction,
  type AppSettings,
  type PrRowSlot,
  type PrSnapshot,
  type T3IntegrationStatus,
  type T3ThreadStatus,
  type TaskLink,
  type TaskSummary,
} from "@repo/contracts";
import {
  GitMergeIcon,
  GitPullRequestArrowIcon,
  GitPullRequestClosedIcon,
  GitPullRequestDraftIcon,
  Link2Icon,
  TriangleAlertIcon,
  WrenchIcon,
  type LucideIcon,
} from "lucide-react";
import type { KeyboardEvent, ReactNode, SyntheticEvent } from "react";
import { FixInMenuItems, usePrSlot } from "~/components/handoff/FixPrMenu";
import { fixChipLabel } from "~/components/handoff/fixPr.logic";
import { mergeButtonLabel, mergeChipLabel } from "~/components/merge/merge.logic";
import { HarnessIcon, SessionMenuItems, T3Icon } from "~/components/sessions/SessionParts";
import { sessionStatusPresentation, sessionTitle, type SessionLink } from "~/components/sessions/sessions.logic";
import { useSessionActions } from "~/components/sessions/useSessionActions";
import { mergeBlockedLine, prReviewLine } from "~/components/task/links.logic";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "~/components/ui/menu";
import { Spinner } from "~/components/ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { linkProps, t3LinkTargets } from "~/lib/t3Links";
import { cn } from "~/lib/utils";
import { useChecksWait } from "~/hooks/useChecksWait";
import { useDialogs } from "~/state/ui";
import { useBoardContext } from "./BoardContext";
import type { ActivityLink, PrLink } from "./cardLinks.logic";
import { CardRun } from "./CardRun";

// PR state colours from T3 Code's pullRequestIcons.tsx (MIT) — see NOTICE.
const PR_STATE: Record<PrSnapshot["state"], { label: string; tone: string; Icon: LucideIcon }> = {
  open: { label: "Open", tone: "text-emerald-600 dark:text-emerald-300/90", Icon: GitPullRequestArrowIcon },
  draft: { label: "Draft", tone: "text-zinc-500 dark:text-zinc-400/80", Icon: GitPullRequestDraftIcon },
  closed: { label: "Closed", tone: "text-red-600 dark:text-red-300/90", Icon: GitPullRequestClosedIcon },
  merged: { label: "Merged", tone: "text-violet-600 dark:text-violet-300/90", Icon: GitMergeIcon },
};

const CHECKS: Record<Exclude<PrSnapshot["checks"], "none">, { label: string; dot: string }> = {
  failing: { label: "Checks failing", dot: "bg-red-500" },
  pending: { label: "Checks pending", dot: "bg-amber-500" },
  passing: { label: "Checks passing", dot: "bg-emerald-500" },
};

export const THREAD_STATUS: Record<T3ThreadStatus, { label: string; dot: string }> = {
  working: { label: "Working", dot: "bg-primary" },
  waiting: { label: "Waiting", dot: "bg-muted-foreground/60" },
  input: { label: "Needs input", dot: "bg-warning" },
  approval: { label: "Needs approval", dot: "bg-warning" },
  failed: { label: "Failed", dot: "bg-error" },
  done: { label: "Done", dot: "bg-success" },
  idle: { label: "Idle", dot: "bg-muted-foreground/40" },
};

export const chipClassName =
  "inline-flex h-5 min-w-0 shrink-0 items-center gap-1 rounded-md px-1 text-xs font-medium text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

const rowClassName =
  "flex min-h-8 w-full min-w-0 cursor-pointer items-center gap-2 rounded-sm px-2 py-1 text-start text-sm text-foreground outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

function RowText({ title, status, dotClass }: { title: string; status: string | null; dotClass: string | null }) {
  return (
    <>
      <span className="min-w-0 flex-1 truncate">{title}</span>
      {status ? (
        <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
          {dotClass ? <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", dotClass)} /> : null}
          {status}
        </span>
      ) : null}
    </>
  );
}

/** Links inside a card must not open the panel or start a drag. */
const stop = (event: SyntheticEvent) => event.stopPropagation();
/** Esc is for the board, whatever has the focus: it drops the pick (see Board). */
const stopKeys = (event: KeyboardEvent) => {
  if (event.key !== "Escape") event.stopPropagation();
};
export const linkHandlers = { onClick: stop, onPointerDown: stop, onKeyDown: stopKeys };

/** The task's PR chips, each with the one action it offers: merge, fix in a session, or Sail's state. */
export function CardPrs({ task, links }: { task: TaskSummary; links: readonly PrLink[] }) {
  return (
    // Several PRs, each with its action, can be wider than the card: they wrap rather than run past its edge.
    <div className="flex min-w-0 flex-wrap items-center gap-1">
      {links.map((link) => (
        <PrChip key={link.id} task={task} link={link} named={links.length > 1} />
      ))}
    </div>
  );
}

/** Merge or Fix alone, for a card that doesn't show its pull requests. */
export function CardPrActions({ task, links }: { task: TaskSummary; links: readonly PrLink[] }) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1">
      {links.map((link) => (
        <PrAction key={link.id} task={task} link={link} named={links.length > 1} />
      ))}
    </div>
  );
}

/** "Open in T3 Code" for the task's thread, or its agent session, whose menu opens it in a terminal. */
export function CardActivity({ task, link }: { task: TaskSummary; link: ActivityLink }) {
  const { t3, settings } = useBoardContext();
  return link.kind === "t3_thread" ? (
    <ThreadButton link={link} t3={t3} settings={settings} />
  ) : (
    <SessionChip taskId={task.id} link={link} />
  );
}

function PrChip({ task, link, named }: { task: TaskSummary; link: PrLink; named: boolean }) {
  const checksWait = useChecksWait(task, link);
  return (
    <PrGroup
      chip={
        <PrStatusChip link={link} mergeAction={prMergeAction(task.status, link.snapshot)} checksWait={checksWait} />
      }
      action={<PrAction task={task} link={link} named={named} />}
    />
  );
}

/**
 * A PR's chip and its action, one group so a row that wraps never puts the action beside another PR. Where even that is
 * too wide the chip is left off, as the action has to stay.
 */
export function PrGroup({ chip, action }: { chip: ReactNode; action: ReactNode }) {
  return (
    <span className="inline-flex max-w-full min-w-0 items-center">
      <CardRun className="[--card-gap:0px]">
        <span className="pe-1">{chip}</span>
      </CardRun>
      {action}
    </span>
  );
}

/** The one action a PR offers. `named` says which PR it is of, on a task with several: their numbers may not show. */
function PrAction({ task, link, named = false }: { task: TaskSummary; link: PrLink; named?: boolean }) {
  const slot = usePrSlot(task, link);
  const { primary } = slot;
  if (!primary) return null;
  const number = named ? link.ref?.number : undefined;
  return primary.kind === "merge" ? (
    <MergeChip taskId={task.id} linkId={link.id} label={mergeChipLabel(primary.action, number)} />
  ) : (
    <FixChip task={task} link={link} slot={slot} number={number} />
  );
}

/** A PR's number with its state's icon colour and a checks dot, linking to it. */
export function PrStatusChip({
  link,
  mergeAction,
  checksWait = null,
}: {
  link: PrLink;
  mergeAction?: ReturnType<typeof prMergeAction>;
  /** When a PR without checks starts counting as passing (`useChecksWait`), while it waits. */
  checksWait?: number | null;
}) {
  const snapshot = link.snapshot;
  const state = snapshot ? PR_STATE[snapshot.state] : null;
  const Icon = state?.Icon ?? Link2Icon;
  const checks = snapshot && snapshot.checks !== "none" ? CHECKS[snapshot.checks] : null;
  const number = link.ref?.number;
  const review = prReviewLine(snapshot);
  const blocked = mergeBlockedLine(snapshot);
  return (
    <Tooltip>
      <TooltipTrigger
        render={<a href={link.url} target="_blank" rel="noreferrer" className={chipClassName} {...linkHandlers} />}
      >
        <Icon aria-hidden className={cn("size-3.5 shrink-0", state?.tone)} />
        <span className="tabular-nums">{number !== undefined ? `#${number}` : "PR"}</span>
        {checks ? <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", checks.dot)} /> : null}
      </TooltipTrigger>
      <TooltipPopup>
        <span className="flex flex-col gap-0.5">
          <span>{snapshot?.title ?? link.label ?? link.url}</span>
          {state || checks ? (
            <span className="text-muted-foreground">{[state?.label, checks?.label].filter(Boolean).join(" · ")}</span>
          ) : null}
          {checksWait !== null ? <span className="text-muted-foreground">{checksWaitText(checksWait)}</span> : null}
          {review ? <span className="text-muted-foreground">{review}</span> : null}
          {blocked ? <span className="text-muted-foreground">{blocked}</span> : null}
          {mergeAction === "armed" ? <span className="text-muted-foreground">Auto-merge on</span> : null}
        </span>
      </TooltipPopup>
    </Tooltip>
  );
}

/** "Fix in →" on a card, or Sail's state with Fix in → in its menu; the menu also holds the Merge that gave way. */
function FixChip({
  task,
  link,
  slot,
  number,
}: {
  task: TaskSummary;
  link: PrLink;
  slot: PrRowSlot;
  number: number | undefined;
}) {
  const openMergePr = useDialogs((s) => s.openMergePr);
  const sail = slot.primary?.kind === "sail" ? slot.primary.state : null;
  const label = fixChipLabel(sail, number);
  return (
    <Menu>
      <Tooltip>
        <TooltipTrigger
          render={
            <MenuTrigger
              render={
                <button
                  type="button"
                  aria-label={label}
                  className={cn(chipClassName, "data-popup-open:bg-accent", !sail && "text-primary hover:text-primary")}
                  {...linkHandlers}
                />
              }
            />
          }
        >
          {sail === "fixing" ? (
            <Spinner size="xs" aria-hidden role="presentation" />
          ) : sail === "gave_up" ? (
            <TriangleAlertIcon aria-hidden className="size-3.5 shrink-0 text-warning" />
          ) : (
            <WrenchIcon aria-hidden className="size-3.5 shrink-0" />
          )}
        </TooltipTrigger>
        <TooltipPopup>{label}</TooltipPopup>
      </Tooltip>
      <MenuPopup align="start" {...linkHandlers}>
        <FixInMenuItems task={task} link={link} />
        {slot.menu.merge ? (
          <>
            <MenuSeparator />
            <MenuItem onClick={() => openMergePr(task.id, link.id)}>
              <GitMergeIcon />
              {mergeButtonLabel(slot.menu.merge)}
            </MenuItem>
          </>
        ) : null}
      </MenuPopup>
    </Menu>
  );
}

function MergeChip({ taskId, linkId, label }: { taskId: string; linkId: string; label: string }) {
  const openMergePr = useDialogs((s) => s.openMergePr);
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label={label}
            className={cn(chipClassName, "text-primary hover:text-primary")}
            {...linkHandlers}
            onClick={(event) => {
              event.stopPropagation();
              openMergePr(taskId, linkId);
            }}
          />
        }
      >
        <GitMergeIcon aria-hidden className="size-3.5 shrink-0" />
      </TooltipTrigger>
      <TooltipPopup>{label}</TooltipPopup>
    </Tooltip>
  );
}

/** "Open in T3 Code" for a thread. Takes the integration and settings, as the task panel is outside the board's context. */
export function ThreadButton({
  link,
  t3,
  settings,
  className,
  row = false,
}: {
  link: Extract<TaskLink, { kind: "t3_thread" }>;
  t3: T3IntegrationStatus;
  settings: AppSettings | undefined;
  className?: string;
  /** A full row with its title and status, for a list, instead of a chip with a tooltip. */
  row?: boolean;
}) {
  const target = t3LinkTargets(link.ref, t3, settings).primary;
  const status = link.snapshot ? THREAD_STATUS[link.snapshot.status] : null;
  const title = link.snapshot?.title ?? link.label ?? "T3 Code thread";
  if (row) {
    return (
      <a {...linkProps(target.href)} title={target.label} className={cn(rowClassName, className)}>
        <T3Icon />
        <RowText title={title} status={status?.label ?? null} dotClass={status?.dot ?? null} />
      </a>
    );
  }
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <a
            {...linkProps(target.href)}
            aria-label={target.label}
            className={cn(chipClassName, className)}
            {...linkHandlers}
          />
        }
      >
        <T3Icon />
        {status ? <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", status.dot)} /> : null}
      </TooltipTrigger>
      <TooltipPopup>
        <span className="flex flex-col gap-0.5">
          <span>{title}</span>
          <span className="text-muted-foreground">{status ? `${status.label} · ${target.label}` : target.label}</span>
        </span>
      </TooltipPopup>
    </Tooltip>
  );
}

export function SessionChip({
  taskId,
  link,
  className,
  row = false,
}: {
  taskId: string;
  link: SessionLink;
  className?: string;
  /** A full row with its title and status, for a list, instead of a chip with a tooltip. */
  row?: boolean;
}) {
  const { open } = useSessionActions(taskId, { fromMenu: true });
  const status = sessionStatusPresentation(link.snapshot);
  const menu = (
    <MenuPopup align="start" {...linkHandlers}>
      <SessionMenuItems link={link} onOpen={(mode) => open(link, mode)} />
    </MenuPopup>
  );
  if (row) {
    return (
      <Menu>
        <MenuTrigger
          render={
            <button
              type="button"
              aria-label={`${sessionTitle(link)}: ${status.label}`}
              className={cn(rowClassName, "data-popup-open:bg-accent", className)}
            />
          }
        >
          <HarnessIcon harness={link.ref.harness} />
          <RowText title={sessionTitle(link)} status={status.label} dotClass={status.dotClass} />
        </MenuTrigger>
        {menu}
      </Menu>
    );
  }
  return (
    <Menu>
      <Tooltip>
        <TooltipTrigger
          render={
            <MenuTrigger
              render={
                <button
                  type="button"
                  aria-label={`${sessionTitle(link)}: ${status.label}`}
                  className={cn(chipClassName, className)}
                  {...linkHandlers}
                />
              }
            />
          }
        >
          <HarnessIcon harness={link.ref.harness} />
          <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", status.dotClass)} />
        </TooltipTrigger>
        <TooltipPopup>
          <span className="flex flex-col gap-0.5">
            <span>{sessionTitle(link)}</span>
            <span className="text-muted-foreground">{status.label}</span>
          </span>
        </TooltipPopup>
      </Tooltip>
      {menu}
    </Menu>
  );
}

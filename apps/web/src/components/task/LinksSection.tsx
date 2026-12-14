import {
  BRAND,
  checksWaitText,
  classifyLink,
  prMergeAction,
  type AppSettings,
  type PrSnapshot,
  type T3IntegrationStatus,
  type TaskDetail,
  type TaskLink,
  type TicketSystem,
} from "@repo/contracts";
import { useQueryClient } from "@tanstack/react-query";
import {
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotIcon,
  ChevronDownIcon,
  ClockIcon,
  CircleXIcon,
  CopyIcon,
  EllipsisIcon,
  GitMergeIcon,
  GitPullRequestArrowIcon,
  EyeIcon,
  GlobeIcon,
  MessageSquareWarningIcon,
  PlusIcon,
  RefreshCwIcon,
  SquareTerminalIcon,
  TicketIcon,
  Trash2Icon,
  TriangleAlertIcon,
  UserRoundCheckIcon,
  WrenchIcon,
} from "lucide-react";
import { useEffect, useState, type FC, type ReactNode } from "react";

import { FixInMenuItems, usePrSlot } from "~/components/handoff/FixPrMenu";
import { PR_SAIL_LABEL, PR_SAIL_TITLE } from "~/components/handoff/fixPr.logic";
import { copyTaskReference } from "~/components/handoff/HandoffActions";
import { ClaudeAI } from "~/components/handoff/providerIcons";
import { T3Icon } from "~/components/sessions/SessionParts";
import { mergeButtonLabel } from "~/components/merge/merge.logic";
import { Badge } from "~/components/ui/badge";
import { Input } from "~/components/ui/input";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "~/components/ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { useChecksWait } from "~/hooks/useChecksWait";
import { cn } from "~/lib/utils";
import { useAddLink, useMergePr, useRefreshLink, useRemoveLink } from "~/state/mutations";
import { queryKeys, useBoard, useSettings } from "~/state/queries";
import { useDialogs } from "~/state/ui";
import { copyToClipboard } from "./InlineInput";
import {
  checkedAgoLabel,
  CLAUDE_ARTIFACT_LABEL,
  describeLinkInput,
  hostnameOf,
  ISSUE_STATE,
  isClaudeArtifactUrl,
  isWebUrl,
  groupLinks,
  CHECKS_WAIT_WHY,
  prReviewLine,
  unrecognisedLinkHint,
  ticketLinkHref,
  type PlainLink,
} from "./links.logic";
import { PANEL_ICON_CLASS, PanelControl, PanelSplitGroup, ROW_HOVER_ACTION_CLASS } from "./PanelControl";
import { PanelLabel } from "./PanelLabel";
import { LinksSummary } from "./SectionSummaries";
import { TaskSection } from "./TaskSection";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { useReadOnly } from "~/state/connection";

export const T3_UNDETECTED: T3IntegrationStatus = {
  detected: false,
  origin: null,
  environmentId: null,
  label: null,
  liveStatus: "off",
  error: null,
};

// PR state colours from T3 (pullRequest/pullRequestIcons.tsx).
const PR_STATE: Record<"open" | "draft" | "closed" | "merged", { label: string; tone: string }> = {
  open: { label: "Open", tone: "text-emerald-600 dark:text-emerald-300/90" },
  draft: { label: "Draft", tone: "text-zinc-500 dark:text-zinc-400/80" },
  closed: { label: "Closed", tone: "text-red-600 dark:text-red-300/90" },
  merged: { label: "Merged", tone: "text-violet-600 dark:text-violet-300/90" },
};

export const LINK_KIND_ICON: Record<TaskLink["kind"], FC<{ className?: string }>> = {
  pr: GitPullRequestArrowIcon,
  ticket: TicketIcon,
  t3_thread: T3Icon,
  issue: CircleDotIcon,
  agent_session: SquareTerminalIcon,
  url: GlobeIcon,
};

/** The icon for a URL link: the Claude mark for a published Claude artifact, a globe for anything else. */
export function UrlIcon({ url, className }: { url: string; className?: string }) {
  return isClaudeArtifactUrl(url) ? <ClaudeAI className={className} /> : <GlobeIcon className={className} />;
}

/** Anchor props: web URLs open in a new tab, app deep links (t3code://) in place. */
export const linkProps = (href: string) => (isWebUrl(href) ? { href, target: "_blank", rel: "noreferrer" } : { href });

/** Removes a link from the cached task right away, refetching if the server refuses. */
export function useRemoveTaskLink(taskId: string) {
  const queryClient = useQueryClient();
  const { mutate: removeLink } = useRemoveLink();
  return (linkId: string) => {
    queryClient.setQueryData<TaskDetail>(queryKeys.task(taskId), (detail) =>
      detail ? { ...detail, links: detail.links.filter((l) => l.id !== linkId) } : detail,
    );
    removeLink(linkId, { onError: () => void queryClient.invalidateQueries({ queryKey: queryKeys.task(taskId) }) });
  };
}

/** PRs, issues, tickets and URLs. The task's threads and agent sessions are in the Sessions section. */
export function LinksSection({ task }: { task: TaskDetail }) {
  const board = useBoard().data;
  const settings = useSettings().data;
  const remove = useRemoveTaskLink(task.id);
  const t3 = board?.integrations.t3 ?? T3_UNDETECTED;
  const { links } = groupLinks(task.links);

  return (
    <TaskSection
      title="Links"
      summary={links.some((link) => link.kind === "pr") && <LinksSummary links={links} />}
      actions={
        <PanelControl
          part="meta"
          title="Copy the task's title, board link and get_task call, to start a new session on it"
          onClick={() => copyTaskReference(task)}
        >
          <CopyIcon className="size-3.5" />
          Copy {BRAND.id} link
        </PanelControl>
      }
    >
      <div className="flex flex-col gap-0.5">
        {links.map((link) => (
          <LinkRow key={link.id} task={task} link={link} settings={settings} onRemove={() => remove(link.id)} />
        ))}
        <EditingControls>
          <AddLinkPopover taskId={task.id} ticketSystems={settings?.ticketSystems ?? []} t3={t3} />
        </EditingControls>
      </div>
    </TaskSection>
  );
}

function LinkRow({
  task,
  link,
  settings,
  onRemove,
}: {
  task: TaskDetail;
  link: PlainLink;
  settings: AppSettings | undefined;
  onRemove: () => void;
}) {
  switch (link.kind) {
    case "pr":
      return <PullRequestRow task={task} link={link} onRemove={onRemove} />;
    case "issue":
      return <IssueRow link={link} onRemove={onRemove} />;
    case "ticket": {
      const href = ticketLinkHref(link, settings?.ticketSystems);
      const system = settings?.ticketSystems.find((s) => s.id === link.ref.system)?.name ?? link.ref.system;
      return (
        <RowWithMenu
          href={href}
          title={href ? `${system}: ${href}` : `${system} ${link.ref.key}`}
          menu={
            <>
              <MenuItem onClick={() => copyToClipboard(link.ref.key, "Ticket key")}>
                <CopyIcon />
                Copy key
              </MenuItem>
              <RemoveItem onRemove={onRemove} />
            </>
          }
        >
          <TicketIcon className={PANEL_ICON_CLASS} />
          <span className="shrink-0 font-mono text-xs">{link.ref.key}</span>
          {link.label ? null : <PanelLabel className="flex-1 font-normal text-muted-foreground">{system}</PanelLabel>}
          {link.label ? (
            <PanelLabel className="flex-1 font-normal text-muted-foreground">{link.label}</PanelLabel>
          ) : null}
        </RowWithMenu>
      );
    }
    case "url": {
      const artifact = isClaudeArtifactUrl(link.url);
      return (
        <RowWithMenu
          href={link.url}
          title={link.url}
          menu={
            <>
              <MenuItem onClick={() => copyToClipboard(link.url, "URL")}>
                <CopyIcon />
                Copy URL
              </MenuItem>
              <RemoveItem onRemove={onRemove} />
            </>
          }
        >
          <UrlIcon url={link.url} className={PANEL_ICON_CLASS} />
          <PanelLabel className="flex-1">
            {link.label ?? (artifact ? CLAUDE_ARTIFACT_LABEL : (hostnameOf(link.url) ?? link.url))}
          </PanelLabel>
          {/* Tells an artifact from a Claude Code session, which wears the same mark. */}
          {artifact ? (
            <Badge variant="secondary" size="sm" className="me-1 shrink-0 text-muted-foreground">
              Artifact
            </Badge>
          ) : null}
        </RowWithMenu>
      );
    }
  }
}

/** A link row whose actions live in a menu revealed on hover. */
function RowWithMenu({
  href,
  title,
  menu,
  action,
  children,
}: {
  href: string | null;
  title: string;
  menu: ReactNode;
  /** An always-visible action between the row and its menu. */
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <PanelSplitGroup>
      {/* oxlint-disable-next-line jsx-a11y/anchor-has-content -- Base UI's render prop receives PanelControl's children */}
      <PanelControl part="fill" title={title} render={href ? <a {...linkProps(href)} /> : <div />}>
        {children}
      </PanelControl>
      {action}
      <RowMenu>{menu}</RowMenu>
    </PanelSplitGroup>
  );
}

function RowMenu({ children }: { children: ReactNode }) {
  return (
    <Menu>
      <MenuTrigger
        render={<PanelControl part="icon" aria-label="Link actions" className={cn("me-1", ROW_HOVER_ACTION_CLASS)} />}
      >
        <EllipsisIcon className="size-3.5" />
      </MenuTrigger>
      <MenuPopup align="end">{children}</MenuPopup>
    </Menu>
  );
}

export function RemoveItem({ onRemove }: { onRemove: () => void }) {
  const readOnly = useReadOnly();
  return (
    <>
      <MenuSeparator />
      <MenuItem variant="destructive" disabled={readOnly} onClick={onRemove}>
        <Trash2Icon />
        Remove link
      </MenuItem>
    </>
  );
}

/** The current time, re-read every `everyMs`, so a "checked Ns ago" label keeps counting. */
function useNow(everyMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(timer);
  }, [everyMs]);
  return now;
}

/** The checks icon's tooltip, with the checks that aren't required to merge beside it. */
function checksHintLabel(label: string, optional: PrSnapshot["optionalChecks"]): string {
  const parts = [
    optional?.pending ? `${optional.pending} optional running` : "",
    optional?.failing ? `${optional.failing} optional failing` : "",
  ].filter(Boolean);
  return parts.length > 0 ? `${label} (${parts.join(", ")})` : label;
}

function PullRequestRow({
  task,
  link,
  onRemove,
}: {
  task: TaskDetail;
  link: Extract<TaskLink, { kind: "pr" }>;
  onRemove: () => void;
}) {
  const { mutate: refresh, isPending: refreshing } = useRefreshLink();
  const { mutate: mergePr, isPending: disabling } = useMergePr();
  const readOnly = useReadOnly();
  const openMergePr = useDialogs((s) => s.openMergePr);
  const snapshot = link.snapshot;
  const mergeAction = prMergeAction(task.status, snapshot);
  const slot = usePrSlot(task, link);
  const checkedAgo = checkedAgoLabel(link.syncedAt, useNow(5_000));
  const checksWait = useChecksWait(task, link);
  const state = snapshot ? PR_STATE[snapshot.state] : null;
  const title = snapshot?.title ?? link.label ?? (link.ref ? link.ref.repo : (hostnameOf(link.url) ?? link.url));
  return (
    <RowWithMenu
      href={link.url}
      title={state ? `${state.label} pull request · ${link.url}` : link.url}
      action={
        <EditingControls>
          <PrSlotAction task={task} link={link} slot={slot} />
          {link.ref ? (
            <PanelControl
              part="icon"
              aria-label="Refresh pull request"
              title={checkedAgo ? `Refresh now (${checkedAgo})` : "Refresh now"}
              disabled={refreshing}
              onClick={() => refresh(link.id)}
            >
              <RefreshCwIcon className={cn("size-3.5", refreshing && "animate-spin")} />
            </PanelControl>
          ) : null}
        </EditingControls>
      }
      menu={
        <>
          {slot.menu.merge ? (
            <MenuItem disabled={readOnly} onClick={() => openMergePr(task.id, link.id)}>
              <GitMergeIcon />
              {mergeButtonLabel(slot.menu.merge)}
            </MenuItem>
          ) : null}
          {slot.menu.fix ? (
            <MenuSub>
              <MenuSubTrigger disabled={readOnly}>
                <WrenchIcon />
                Fix in
              </MenuSubTrigger>
              <MenuSubPopup>
                <FixInMenuItems task={task} link={link} />
              </MenuSubPopup>
            </MenuSub>
          ) : null}
          {mergeAction === "armed" ? (
            <MenuItem
              disabled={disabling || readOnly}
              onClick={() => mergePr({ linkId: link.id, action: "disable_auto" })}
            >
              <GitMergeIcon />
              Disable auto-merge
            </MenuItem>
          ) : null}
          <MenuItem onClick={() => copyToClipboard(link.url, "URL")}>
            <CopyIcon />
            Copy URL
          </MenuItem>
          <RemoveItem onRemove={onRemove} />
        </>
      }
    >
      <GitPullRequestArrowIcon className={cn("size-4 shrink-0", state?.tone ?? "text-muted-foreground")} />
      {link.ref ? <span className="shrink-0 tabular-nums text-muted-foreground">#{link.ref.number}</span> : null}
      <PanelLabel className="min-w-16 flex-1">{title}</PanelLabel>
      {snapshot ? (
        // Shrinks and clips rather than spilling under the action slot, refresh button and menu when even the
        // icons don't fit.
        <span className="flex min-w-0 shrink items-center gap-1.5 overflow-hidden text-xs font-normal">
          {snapshot.state === "open" && snapshot.autoMerge ? (
            <>
              <Badge variant="info" size="sm" className={COMPACT_PANEL_HIDE}>
                Auto-merge on
              </Badge>
              <Hint label="Auto-merge on" className={COMPACT_PANEL_SHOW}>
                <GitMergeIcon className="size-3.5 text-info-foreground" />
              </Hint>
            </>
          ) : null}
          {snapshot.mergeable === "conflicting" ? (
            <Hint label="Merge conflicts">
              <TriangleAlertIcon className="size-3.5 text-warning" />
            </Hint>
          ) : null}
          {snapshot.checks === "passing" ? (
            <Hint label={checksHintLabel("Checks passing", snapshot.optionalChecks)}>
              <CircleCheckIcon className="size-3.5 text-success" />
            </Hint>
          ) : snapshot.checks === "failing" ? (
            <Hint label={checksHintLabel("Checks failing", snapshot.optionalChecks)}>
              <CircleXIcon className="size-3.5 text-destructive-foreground" />
            </Hint>
          ) : snapshot.checks === "pending" ? (
            <Hint label={checksHintLabel("Checks running", snapshot.optionalChecks)}>
              <CircleDashedIcon className="size-3.5 text-warning" />
            </Hint>
          ) : checksWait !== null ? (
            <ChecksWait until={checksWait} />
          ) : null}
          {/* The refresh button's tooltip repeats it, so it goes first when the panel is narrow. */}
          {checkedAgo ? (
            <span className={cn("text-muted-foreground/80 tabular-nums", NARROW_PANEL_HIDE)}>{checkedAgo}</span>
          ) : null}
          <ReviewStatus snapshot={snapshot} />
        </span>
      ) : null}
    </RowWithMenu>
  );
}

/*
 * The task panel (and the window's side column) is the `@container`. Below these widths the PR row drops its least useful text
 * first: "checked … ago", then the words of the checks wait and the review status, which become an icon with the
 * text in its tooltip.
 */
const NARROW_PANEL_HIDE = "@max-[620px]:hidden";
const COMPACT_PANEL_HIDE = "@max-[520px]:hidden";
const COMPACT_PANEL_SHOW = "hidden @max-[520px]:flex";

const REVIEW_STATUS = {
  approved: { text: "Approved", tone: "text-success-foreground", Icon: UserRoundCheckIcon },
  changes_requested: { text: "Changes requested", tone: "text-warning-foreground", Icon: MessageSquareWarningIcon },
  review_required: { text: "Review required", tone: "text-muted-foreground", Icon: EyeIcon },
} as const;

/** The wait for checks on a PR that has none: a clock and when it ends, the clock alone in a narrow panel. */
function ChecksWait({ until }: { until: number }) {
  const text = checksWaitText(until);
  // The time is what the user needs, so only the words before it give way when the row is short of room.
  const timeAt = text.lastIndexOf(" ") + 1;
  const label = (
    <span className="flex max-w-72 flex-col gap-0.5">
      <span>{text}</span>
      <span className="text-muted-foreground">{CHECKS_WAIT_WHY}</span>
    </span>
  );
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            className="flex min-w-16 items-center gap-1 text-muted-foreground @max-[520px]:min-w-3.5"
            aria-label={text}
          />
        }
      >
        <ClockIcon aria-hidden className="size-3.5 shrink-0" />
        <span className={cn("truncate", COMPACT_PANEL_HIDE)}>{text.slice(0, timeAt)}</span>
        <span className={cn("shrink-0 tabular-nums", COMPACT_PANEL_HIDE)}>{text.slice(timeAt)}</span>
      </TooltipTrigger>
      <TooltipPopup>{label}</TooltipPopup>
    </Tooltip>
  );
}

/** The PR's review decision: words in a wide panel, an icon with the words in its tooltip in a narrow one. */
function ReviewStatus({ snapshot }: { snapshot: PrSnapshot }) {
  const decision = snapshot.reviewDecision;
  if (decision !== "approved" && decision !== "changes_requested" && decision !== "review_required") return null;
  const { text, tone, Icon } = REVIEW_STATUS[decision];
  const label = decision === "review_required" ? (prReviewLine(snapshot) ?? "Needs approval") : text;
  return (
    <>
      <Hint label={label} className={cn("min-w-0", COMPACT_PANEL_HIDE)}>
        <span className={cn("truncate", tone)}>{text}</span>
      </Hint>
      <Hint label={label} className={COMPACT_PANEL_SHOW}>
        <Icon className={cn("size-3.5", tone)} />
      </Hint>
    </>
  );
}

/** The PR row's one action slot: Merge, Fix in →, or what Sail's Fix PRs is doing (`prRowSlot`). */
function PrSlotAction({
  task,
  link,
  slot,
}: {
  task: TaskDetail;
  link: Extract<TaskLink, { kind: "pr" }>;
  slot: ReturnType<typeof usePrSlot>;
}) {
  const openMergePr = useDialogs((s) => s.openMergePr);
  const { primary } = slot;
  switch (primary?.kind) {
    case "merge":
      return (
        <PanelControl part="meta" tone="primary" onClick={() => openMergePr(task.id, link.id)}>
          <GitMergeIcon className="size-3.5" />
          {mergeButtonLabel(primary.action)}
        </PanelControl>
      );
    case "fix":
      return (
        <Menu>
          <MenuTrigger
            render={<PanelControl part="meta" tone="primary" title="Start a session to fix this pull request" />}
          >
            <WrenchIcon className="size-3.5" />
            Fix in
            <ChevronDownIcon className="size-3" />
          </MenuTrigger>
          <MenuPopup align="end">
            <FixInMenuItems task={task} link={link} />
          </MenuPopup>
        </Menu>
      );
    case "sail":
      return (
        <Badge
          variant={primary.state === "fixing" ? "info" : "warning"}
          size="sm"
          className="me-1 shrink-0"
          title={PR_SAIL_TITLE[primary.state]}
        >
          {PR_SAIL_LABEL[primary.state]}
        </Badge>
      );
    default:
      return null;
  }
}

function IssueRow({ link, onRemove }: { link: Extract<TaskLink, { kind: "issue" }>; onRemove: () => void }) {
  const snapshot = link.snapshot;
  const state = snapshot ? ISSUE_STATE[snapshot.state] : null;
  const title = snapshot?.title ?? link.label ?? link.ref.repo;
  return (
    <RowWithMenu
      href={link.url}
      title={state ? `${state.label} issue · ${link.url}` : link.url}
      menu={
        <>
          <MenuItem onClick={() => copyToClipboard(link.url, "URL")}>
            <CopyIcon />
            Copy URL
          </MenuItem>
          <RemoveItem onRemove={onRemove} />
        </>
      }
    >
      <CircleDotIcon className={cn("size-4 shrink-0", state?.tone ?? "text-muted-foreground")} />
      <span className="shrink-0 tabular-nums text-muted-foreground">#{link.ref.number}</span>
      <PanelLabel className="flex-1">{title}</PanelLabel>
      {state ? <span className={cn("shrink-0 text-xs font-normal", state.tone)}>{state.label}</span> : null}
    </RowWithMenu>
  );
}

function Hint({ label, className, children }: { label: string; className?: string; children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger render={<span className={cn("flex", className)} aria-label={label} />}>{children}</TooltipTrigger>
      <TooltipPopup>{label}</TooltipPopup>
    </Tooltip>
  );
}

function AddLinkPopover({
  taskId,
  ticketSystems,
  t3,
}: {
  taskId: string;
  ticketSystems: readonly TicketSystem[];
  t3: T3IntegrationStatus;
}) {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState("");
  const { mutate: addLink, isPending } = useAddLink();
  const classified = classifyLink(value, { ticketSystems, t3 });
  const preview = describeLinkInput(classified, ticketSystems);
  const PreviewIcon = preview ? LINK_KIND_ICON[preview.kind] : null;

  const submit = () => {
    if (!classified || isPending) return;
    addLink(
      { taskId, value: value.trim() },
      {
        onSuccess: () => {
          setValue("");
          setOpen(false);
        },
      },
    );
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setValue("");
      }}
    >
      <PopoverTrigger render={<PanelControl part="row" tone="muted" />}>
        <PlusIcon className={PANEL_ICON_CLASS} />
        <PanelLabel>Add link</PanelLabel>
      </PopoverTrigger>
      <PopoverPopup align="start" width="md" padding="compact">
        <form
          className="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <Input
            autoFocus
            aria-label="Link"
            size="sm"
            value={value}
            placeholder="Paste a PR, ticket key, T3 thread or URL"
            onChange={(event) => setValue(event.currentTarget.value)}
          />
          <div className="flex min-h-5 items-center gap-1.5 text-xs text-muted-foreground">
            {preview && PreviewIcon ? (
              <>
                {classified?.kind === "url" ? (
                  <UrlIcon url={classified.url} className="size-3.5 shrink-0" />
                ) : (
                  <PreviewIcon className="size-3.5 shrink-0" />
                )}
                <span className="min-w-0 truncate text-foreground/80">{preview.label}</span>
                <span className="ms-auto shrink-0">Enter to add</span>
              </>
            ) : value.trim() ? (
              <span>{unrecognisedLinkHint(value, t3)}</span>
            ) : (
              <span>Detects GitHub PRs, ticket keys, T3 Code threads and URLs.</span>
            )}
          </div>
        </form>
      </PopoverPopup>
    </Popover>
  );
}

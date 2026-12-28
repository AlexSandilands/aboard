import {
  AGENT_HARNESSES,
  type AppSettings,
  type T3IntegrationStatus,
  type TaskDetail,
  type TaskLink,
  leftBehind,
  taskLabel,
} from "@repo/contracts";
import { ChevronDownIcon, CopyIcon, ExternalLinkIcon } from "lucide-react";
import { useState } from "react";

import { MachineLabel } from "~/components/sessions/MachineLabel";
import { HarnessIcon, SessionMenuItems, T3Icon } from "~/components/sessions/SessionParts";
import {
  folderName,
  isSettledSession,
  sessionName,
  sessionStatusPresentation,
  sessionTitle,
  type SessionLink,
} from "~/components/sessions/sessions.logic";
import { useSessionActions } from "~/components/sessions/useSessionActions";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "~/components/ui/menu";
import { Spinner } from "~/components/ui/spinner";
import { linkProps, openHref, t3LinkTargets } from "~/lib/t3Links";
import { formatRelativeTimeLabel } from "~/lib/timestampFormat";
import { cn } from "~/lib/utils";
import { useFleet } from "~/state/fleet";
import { CLOUD_RESUME_HINT, cloudOpenTitle } from "~/components/handoff/cloudRunner.logic";
import { useSettings, useT3Status } from "~/state/queries";
import { copyToClipboard } from "./InlineInput";
import { RemoveItem, T3_UNDETECTED, useRemoveTaskLink } from "./LinksSection";
import {
  groupLinks,
  isActiveThread,
  previewRows,
  SESSION_PREVIEW_COUNT,
  threadDetails,
  threadModelsDiffer,
  threadStatusPresentation,
  threadTitle,
} from "./links.logic";
import { PANEL_ICON_CLASS, PanelControl, PanelSplitGroup, PanelSplitSeparator } from "./PanelControl";
import { PanelLabel } from "./PanelLabel";
import { SessionsSummary } from "./SectionSummaries";
import { TaskSection } from "./TaskSection";
import { useReadOnly } from "~/state/connection";

/** The task's T3 threads and agent sessions, in a section of their own so Links stays PRs, issues, tickets and URLs. */
export function SessionsSection({ task }: { task: TaskDetail }) {
  const settings = useSettings().data;
  const remove = useRemoveTaskLink(task.id);
  const t3 = useT3Status() ?? T3_UNDETECTED;
  const [showAll, setShowAll] = useState(false);
  const { sessionRows, folded } = groupLinks(task.links);
  const threads = sessionRows.filter((row) => row.kind === "t3_thread");
  // One thread keeps the compact row; several get details so they can be told apart.
  const multiThread =
    threads.length > 1 ? { firstId: threads[0]!.id, showModel: threadModelsDiffer(threads) } : undefined;
  const { shown, hidden } = previewRows(sessionRows, showAll);
  // A started task that moved to another machine since a session ran: opening it would write code where the
  // task no longer is. Unknown while the machines load, so nothing is turned off on a guess.
  const machines = useFleet().data?.machines;
  const holder = task.hold ? machines?.find((m) => m.id === task.hold!.machineId) : undefined;
  const codeAt = task.hold ? holder?.instanceId : null;
  const movedFrom = (link: SessionLink): string | null =>
    codeAt !== undefined && leftBehind(task, link, codeAt)
      ? `This session ran on ${link.ref.machine?.name ?? "this machine"}, and ${taskLabel(task)} has moved to ${holder?.name ?? "this machine"} since. Start a new session on it from the hand-off menu.`
      : null;

  return (
    <TaskSection
      title="Sessions"
      summary={
        sessionRows.length > 0 && <SessionsSummary rows={sessionRows} taskId={task.id} t3={t3} settings={settings} />
      }
    >
      <div className="flex flex-col gap-0.5">
        {sessionRows.length === 0 ? (
          <p className="px-2.5 py-1 text-xs text-muted-foreground">No coding sessions yet</p>
        ) : null}
        {shown.map((row) =>
          row.kind === "t3_thread" ? (
            <T3ThreadRow
              key={row.id}
              taskId={task.id}
              link={row}
              t3={t3}
              settings={settings}
              multiThread={multiThread}
              sessions={folded.get(row.id) ?? []}
              onRemove={() => remove(row.id)}
              onRemoveSession={remove}
            />
          ) : (
            <SessionRow
              key={row.id}
              taskId={task.id}
              link={row}
              movedFrom={movedFrom(row)}
              onRemove={() => remove(row.id)}
            />
          ),
        )}
        {sessionRows.length > SESSION_PREVIEW_COUNT ? (
          <PanelControl
            part="meta"
            tone="muted"
            className="ms-2 self-start"
            aria-expanded={showAll}
            onClick={() => setShowAll(!showAll)}
          >
            {showAll ? "Show fewer" : `Show ${hidden} more`}
          </PanelControl>
        ) : null}
      </div>
    </TaskSection>
  );
}

interface MultiThread {
  firstId: string;
  showModel: boolean;
}

function T3ThreadRow({
  taskId,
  link,
  t3,
  settings,
  multiThread,
  sessions,
  onRemove,
  onRemoveSession,
}: {
  taskId: string;
  link: Extract<TaskLink, { kind: "t3_thread" }>;
  t3: T3IntegrationStatus;
  settings: AppSettings | undefined;
  multiThread: MultiThread | undefined;
  /** The Claude Code sessions folded into this thread's menu. */
  sessions: ReadonlyArray<SessionLink>;
  onRemove: () => void;
  onRemoveSession: (linkId: string) => void;
}) {
  const { open } = useSessionActions(taskId, { fromMenu: true });
  const targets = t3LinkTargets(link.ref, t3, settings);
  const snapshot = link.snapshot;
  const status = snapshot ? threadStatusPresentation(snapshot.status) : null;
  const showOpenLabel = !multiThread || multiThread.firstId === link.id;
  // The first row says what it opens; another with nothing to be told by still needs a name.
  const title = threadTitle(link) ?? (showOpenLabel ? null : "T3 Code thread");
  const details = multiThread
    ? [
        ...threadDetails(snapshot, { showModel: multiThread.showModel }),
        snapshot?.lastActivityAt ? formatRelativeTimeLabel(snapshot.lastActivityAt) : null,
        // Never read here: when it was linked is all there is to tell several apart by.
        snapshot ? null : `Linked ${formatRelativeTimeLabel(link.createdAt)}`,
      ].filter(Boolean)
    : [];
  const dimmed = !isActiveThread(snapshot);
  const statusBadge = status ? (
    <span className={cn("flex shrink-0 items-center gap-1.5 text-xs font-normal", status.colorClass)}>
      <span aria-hidden className={cn("size-1.5 rounded-full", status.dotClass)} />
      {status.label}
    </span>
  ) : null;
  const machineLabel = link.ref.machine ? (
    <MachineLabel instanceId={link.ref.machine.id} name={link.ref.machine.name} />
  ) : null;
  return (
    <PanelSplitGroup className={cn(dimmed && "opacity-60 hover:opacity-100 has-[[data-popup-open]]:opacity-100")}>
      <PanelControl
        part="primary"
        title={targets.primary.label}
        className={cn(multiThread && "h-auto items-start py-1.5")}
        render={<a {...linkProps(targets.primary.href)} />}
      >
        <T3Icon className={PANEL_ICON_CLASS} />
        {multiThread ? (
          <span className="flex min-w-0 flex-1 flex-col gap-1">
            <span className="flex min-w-0 items-center gap-2.5">
              {showOpenLabel ? <PanelLabel className="shrink-0">Open in T3 Code</PanelLabel> : null}
              <PanelLabel className={cn("flex-1", showOpenLabel && "font-normal text-muted-foreground")}>
                {title}
              </PanelLabel>
              {machineLabel}
              {statusBadge}
            </span>
            {details.length > 0 ? (
              <span className="min-w-0 truncate text-xs leading-4 font-normal text-muted-foreground">
                {details.join(" · ")}
              </span>
            ) : null}
          </span>
        ) : (
          <>
            <PanelLabel className="shrink-0">Open in T3 Code</PanelLabel>
            <PanelLabel className="flex-1 font-normal text-muted-foreground">{title}</PanelLabel>
            {machineLabel}
            {statusBadge}
          </>
        )}
      </PanelControl>
      <PanelSplitSeparator />
      <Menu>
        <MenuTrigger
          render={
            <PanelControl
              part="secondary"
              aria-label="More thread actions"
              className={cn(multiThread && "h-auto self-stretch")}
            />
          }
        >
          <ChevronDownIcon className={PANEL_ICON_CLASS} />
        </MenuTrigger>
        <MenuPopup align="end">
          {targets.secondary ? (
            <MenuItem onClick={() => openHref(targets.secondary!.href)}>
              <ExternalLinkIcon />
              {targets.secondary.label}
            </MenuItem>
          ) : null}
          <MenuItem onClick={() => copyToClipboard(link.ref.threadId, "thread id")}>
            <CopyIcon />
            Copy thread id
          </MenuItem>
          {sessions.length > 0 ? (
            <>
              <MenuSeparator />
              <MenuGroup>
                <MenuGroupLabel>Claude Code sessions</MenuGroupLabel>
                {sessions.map((session) => (
                  <FoldedSession
                    key={session.id}
                    link={session}
                    onOpen={(mode) => open(session, mode)}
                    onRemove={() => onRemoveSession(session.id)}
                  />
                ))}
              </MenuGroup>
            </>
          ) : null}
          <RemoveItem onRemove={onRemove} />
        </MenuPopup>
      </Menu>
    </PanelSplitGroup>
  );
}

/** A session that belongs to the thread above it: a submenu of what a session row offers. */
function FoldedSession({
  link,
  onOpen,
  onRemove,
}: {
  link: SessionLink;
  onOpen: (mode: "resume" | "fork") => void;
  onRemove: () => void;
}) {
  const status = sessionStatusPresentation(link.snapshot);
  return (
    <MenuSub>
      <MenuSubTrigger>
        <HarnessIcon harness={link.ref.harness} />
        <span className="min-w-0 max-w-56 truncate">{sessionTitle(link)}</span>
        <span className={cn("flex shrink-0 items-center gap-1.5 text-xs", status.colorClass)}>
          <span aria-hidden className={cn("size-1.5 rounded-full", status.dotClass)} />
          {status.label}
        </span>
      </MenuSubTrigger>
      <MenuSubPopup>
        <SessionMenuItems link={link} onOpen={onOpen} />
        <MenuItem onClick={() => copyToClipboard(link.ref.sessionId, "session id")}>
          <CopyIcon />
          Copy session id
        </MenuItem>
        <RemoveItem onRemove={onRemove} />
      </MenuSubPopup>
    </MenuSub>
  );
}

/** An agent session: its name, folder and live status; a click opens it in a terminal, the rest is in its menu. */
function SessionRow({
  taskId,
  link,
  movedFrom,
  onRemove,
}: {
  taskId: string;
  link: SessionLink;
  /** Why it can't be opened again: the task has moved to another machine since it ran; null when it can. */
  movedFrom: string | null;
  onRemove: () => void;
}) {
  const { open, opening } = useSessionActions(taskId);
  const status = sessionStatusPresentation(link.snapshot);
  const harness = AGENT_HARNESSES[link.ref.harness].label;
  const name = sessionName(link);
  const readOnly = useReadOnly();
  // A session on a machine is opened by asking the machine, which resumes it in tmux there.
  const available = Boolean(link.ref.machine) && !movedFrom;
  return (
    <PanelSplitGroup className={cn(isSettledSession(link.snapshot) && "opacity-80 hover:opacity-100")}>
      <PanelControl
        part="primary"
        className="h-auto min-h-8 py-1.5"
        title={
          movedFrom ? movedFrom : link.ref.machine ? cloudOpenTitle(link.ref.machine.name) : `${CLOUD_RESUME_HINT}.`
        }
        disabled={opening !== null || !available || readOnly}
        aria-busy={opening !== null}
        onClick={() => open(link)}
      >
        {opening ? (
          <Spinner size="sm" aria-label="Opening" />
        ) : (
          <HarnessIcon harness={link.ref.harness} className="size-4" />
        )}
        {/* Where it runs and its status go on a second line when the name would be cut short beside them. */}
        <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5 gap-y-2">
          <PanelLabel className="flex-auto">{name ?? `${harness} session`}</PanelLabel>
          <span className="flex max-w-full min-w-0 items-center gap-2.5">
            {link.ref.machine ? (
              // On a machine the folder joins its name, so the row says which checkout there it works in.
              <MachineLabel instanceId={link.ref.machine.id} name={link.ref.machine.name} folder={link.ref.cwd} />
            ) : movedFrom ? (
              // Left here when the task moved to a machine: said, since the task's other rows are that machine's.
              <MachineLabel machineId={null} name="This machine" folder={link.ref.cwd} />
            ) : (
              <PanelLabel className="max-w-48 font-normal text-muted-foreground">{folderName(link.ref.cwd)}</PanelLabel>
            )}
            <span className={cn("flex shrink-0 items-center gap-1.5 text-xs font-normal", status.colorClass)}>
              <span aria-hidden className={cn("size-1.5 rounded-full", status.dotClass)} />
              {link.snapshot?.inApp && !isSettledSession(link.snapshot) ? `${status.label} in T3` : status.label}
            </span>
          </span>
        </span>
      </PanelControl>
      <PanelSplitSeparator />
      <Menu>
        <MenuTrigger render={<PanelControl part="secondary" aria-label="More session actions" />}>
          <ChevronDownIcon className={PANEL_ICON_CLASS} />
        </MenuTrigger>
        <MenuPopup align="end">
          <SessionMenuItems link={link} includeOpen={false} onOpen={(mode) => open(link, mode)} />
          <MenuItem onClick={() => copyToClipboard(link.ref.sessionId, "session id")}>
            <CopyIcon />
            Copy session id
          </MenuItem>
          <MenuItem onClick={() => copyToClipboard(link.ref.cwd, "folder")}>
            <CopyIcon />
            Copy folder
          </MenuItem>
          <RemoveItem onRemove={onRemove} />
        </MenuPopup>
      </Menu>
    </PanelSplitGroup>
  );
}

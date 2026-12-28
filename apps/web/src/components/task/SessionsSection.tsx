import {
  AGENT_HARNESSES,
  type AppSettings,
  type T3IntegrationStatus,
  type TaskDetail,
  type TaskLink,
  leftBehind,
  taskLabel,
} from "@repo/contracts";
import { CopyIcon, EllipsisIcon, ExternalLinkIcon } from "lucide-react";
import { useState, type ComponentProps, type ReactNode } from "react";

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
import { Button } from "~/components/ui/button";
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
import { ADD_ROW, IN_LINE, OneRow, StateWord } from "~/components/shared/OneRow";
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
  // Several get details, so they can be told apart.
  const multiThread = threads.length > 1 ? { showModel: threadModelsDiffer(threads) } : undefined;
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
      <div>
        {sessionRows.length === 0 ? (
          <p className={cn(IN_LINE, "py-1 text-xs text-muted-foreground")}>No coding sessions yet</p>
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
          <button type="button" aria-expanded={showAll} className={ADD_ROW} onClick={() => setShowAll(!showAll)}>
            <span className="col-start-2 text-xs">{showAll ? "Show fewer" : `Show ${hidden} more`}</span>
          </button>
        ) : null}
      </div>
    </TaskSection>
  );
}

interface MultiThread {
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
  const dimmed = !isActiveThread(snapshot);
  const menu = (
    <>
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
    </>
  );
  return (
    <WorkRow
      icon={<T3Icon className="size-4" />}
      name={threadTitle(link) ?? "T3 Code thread"}
      about={[
        "T3 Code",
        link.ref.machine ? `on ${link.ref.machine.name}` : null,
        multiThread ? threadDetails(snapshot, { showModel: multiThread.showModel }).join(" · ") : null,
        snapshot?.lastActivityAt ? formatRelativeTimeLabel(snapshot.lastActivityAt) : null,
        // Never read here: when it was linked is all there is to tell several apart by.
        multiThread && !snapshot ? `Linked ${formatRelativeTimeLabel(link.createdAt)}` : null,
      ]}
      status={status}
      dimmed={dimmed}
      title={targets.primary.label}
      target={linkProps(targets.primary.href)}
      menuLabel="More thread actions"
      menu={menu}
    />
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
  const menu = (
    <>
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
    </>
  );
  const title = movedFrom
    ? movedFrom
    : link.ref.machine
      ? cloudOpenTitle(link.ref.machine.name)
      : `${CLOUD_RESUME_HINT}.`;
  return (
    <WorkRow
      icon={
        opening ? (
          <Spinner size="sm" aria-label="Opening" />
        ) : (
          <HarnessIcon harness={link.ref.harness} className="size-4" />
        )
      }
      name={name ?? `${harness} session`}
      about={[
        harness,
        link.ref.machine
          ? `on ${link.ref.machine.name === "This machine" ? "this machine" : link.ref.machine.name}`
          : movedFrom
            ? "on this machine"
            : null,
        folderName(link.ref.cwd),
      ]}
      status={
        link.snapshot?.inApp && !isSettledSession(link.snapshot)
          ? { ...status, label: `${status.label} in T3` }
          : status
      }
      dimmed={isSettledSession(link.snapshot)}
      title={title}
      target={{
        disabled: opening !== null || !available || readOnly,
        "aria-busy": opening !== null,
        onClick: () => open(link),
      }}
      menuLabel="More session actions"
      menu={menu}
    />
  );
}

/**
 * A thread or a session, both alike. Its name over what it is, and its status and menu centred on the two
 * lines beside them.
 */
function WorkRow({
  icon,
  name,
  about,
  status,
  dimmed,
  title,
  target,
  menuLabel,
  menu,
}: {
  icon: ReactNode;
  name: string;
  about: ReadonlyArray<string | null>;
  status: { label: string; colorClass: string; dotClass: string } | null;
  dimmed: boolean;
  title: string;
  target: ComponentProps<typeof OneRow>["target"];
  menuLabel: string;
  menu: ReactNode;
}) {
  return (
    <OneRow
      centered
      icon={icon}
      title={title}
      name={<span className={cn("block truncate", dimmed && "text-muted-foreground")}>{name}</span>}
      detail={<span className="block truncate">{about.filter(Boolean).join(" · ")}</span>}
      target={target}
      end={
        status ? (
          // Colour is for one that waits on you or is at work; one that has stopped needs none.
          <StateWord dot={status.dotClass} tone={dimmed ? "text-muted-foreground" : status.colorClass}>
            {status.label}
          </StateWord>
        ) : null
      }
      menuShown
      menu={
        <Menu>
          <MenuTrigger render={<Button size="icon-xs" variant="ghost-muted" aria-label={menuLabel} />}>
            <EllipsisIcon />
          </MenuTrigger>
          <MenuPopup align="end">{menu}</MenuPopup>
        </Menu>
      }
    />
  );
}

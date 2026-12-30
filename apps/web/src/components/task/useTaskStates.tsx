import { taskLabel, type TaskDetail, type TaskRef, type TaskResolution } from "@repo/contracts";
import {
  ArrowRightLeftIcon,
  CircleCheckBigIcon,
  ClockIcon,
  CopyIcon,
  RefreshCwIcon,
  ServerIcon,
  ServerOffIcon,
  TriangleAlertIcon,
  XCircleIcon,
  XIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { useOpenTask } from "~/components/board/boardNavigation";
import { LinkedText } from "~/components/shared/LinkedText";
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { useNow } from "~/hooks/useNow";
import { useConnection, useReadOnly } from "~/state/connection";
import { useCheckMachine } from "~/state/fleet";
import { useDismissAttention, useRetryImport } from "~/state/mutations";
import { useSettingsSelect } from "~/state/queries";
import { machineNote } from "./attentionFlags.logic";
import { importNotice, type ImportNotice } from "./import.logic";
import { NowRow } from "./NowRow";
import { useMachineNeed, useRunOn } from "./RunOn";
import { movingText, offlineNote, sinceText } from "./runOn.logic";

/**
 * Now's rows for what the task as a whole is in: closed, moving to a machine or waiting for one, or being imported. A
 * hook rather than a component, as Now itself is only shown when it has a row.
 */
export function useTaskStates(task: TaskDetail): ReactNode[] {
  const { placement } = useRunOn(task);
  const machine = machineNote(useMachineNeed(task), task.attention);
  const archivedBoard = useConnection((state) => state.archived);
  const now = useNow(15_000, Boolean(task.moving));
  const importing = importNotice(task, useSettingsSelect((settings) => settings.ticketSystems) ?? []);
  const rows: ReactNode[] = [];
  if (task.resolution || task.resolves.length > 0) rows.push(<ClosedRow key="closed" task={task} />);
  if (placement.state === "held" && placement.offline && placement.machine) {
    const { text, retry } = offlineNote(placement, { archived: archivedBoard });
    rows.push(
      <NowRow
        key="offline"
        role="status"
        icon={<ServerOffIcon />}
        name={`${placement.machineName} ${sinceText(placement.machine.lastSeenAt)}`}
        actions={retry ? <CheckMachineButton machineId={placement.machine.id} /> : null}
      >
        <Message>{text}</Message>
      </NowRow>,
    );
  }
  const moving = movingText(task, now.getTime());
  if (moving) {
    rows.push(<NowRow key="moving" role="status" icon={<ArrowRightLeftIcon />} name={moving} />);
  }
  if (machine) {
    rows.push(
      <NowRow
        key="machine"
        role="status"
        icon={machine.choose ? <ServerIcon /> : <ClockIcon />}
        tone={machine.flag ? "warning" : undefined}
        name={machine.title}
        actions={
          machine.flag ? (
            <DismissFlagButton
              taskId={task.id}
              flagKey={machine.flag.key}
              title="Stop flagging this task for having no machine"
            />
          ) : null
        }
      >
        <Message>{machine.detail}</Message>
      </NowRow>,
    );
  }
  if (importing) rows.push(<ImportRow key="import" task={task} notice={importing} />);
  return rows;
}

const Message = ({ children }: { children: string }) => (
  <p className="text-sm text-foreground/85 wrap-anywhere">
    <LinkedText>{children}</LinkedText>
  </p>
);

function CheckMachineButton({ machineId }: { machineId: string }) {
  const check = useCheckMachine();
  return (
    <Button variant="outline" size="xs" busy={check.isPending} onClick={() => check.mutate(machineId)}>
      Try now
    </Button>
  );
}

function DismissFlagButton({ taskId, flagKey, title }: { taskId: string; flagKey: string; title: string }) {
  const { mutate: dismiss } = useDismissAttention();
  const readOnly = useReadOnly();
  return (
    <Button
      size="icon-xs"
      variant="ghost-muted"
      className="-me-1.5"
      aria-label="Dismiss"
      title={title}
      disabled={readOnly}
      onClick={() => dismiss({ taskId, key: flagKey })}
    >
      <XIcon />
    </Button>
  );
}

/** A task's import while it runs, and why it failed; for an imported epic, how far its tasks' imports have got. */
function ImportRow({ task, notice }: { task: TaskDetail; notice: ImportNotice }) {
  const { mutate: retry, isPending } = useRetryImport();
  const readOnly = useReadOnly();
  const failed = notice.state === "failed";
  // Present while the failure still flags the task; gone once dismissed, when the row stays as plain information.
  const flag = task.attention.find((a) => a.kind === "import_failed");
  return (
    <NowRow
      role={failed ? undefined : "status"}
      icon={failed ? <TriangleAlertIcon /> : <Spinner size="sm" tone="muted" />}
      tone={failed ? "warning" : "muted"}
      name={notice.title}
      actions={
        <>
          {/* A running import can be left pending with nothing behind it (its task was archived over a restart). */}
          {notice.state === "epic" ? null : (
            <Button
              size="xs"
              variant={failed ? "outline" : "ghost-muted"}
              title={failed ? "Import it again" : "Start the import again if it seems stuck"}
              busy={isPending}
              disabled={readOnly}
              onClick={() => retry(task.id)}
            >
              <RefreshCwIcon />
              Retry
            </Button>
          )}
          {failed && flag ? (
            <DismissFlagButton
              taskId={task.id}
              flagKey={flag.key}
              title="Stop flagging this task for the failed import"
            />
          ) : null}
        </>
      }
    >
      <Message>{notice.text}</Message>
    </NowRow>
  );
}

const CLOSED_ICON = { wont_do: XCircleIcon, duplicate: CopyIcon, completed: CircleCheckBigIcon } as const;

const CLOSED_AS: Record<TaskResolution, (byTask: boolean) => string> = {
  wont_do: () => "Closed as won't do",
  duplicate: (byTask) => (byTask ? "Closed as a duplicate of" : "Closed as a duplicate"),
  completed: (byTask) => (byTask ? "Closed, done by" : "Closed, done elsewhere"),
};

/** Why a closed task is closed, and which tasks this one also resolved. */
function ClosedRow({ task }: { task: TaskDetail }) {
  const Icon = CLOSED_ICON[task.resolution ?? "completed"];
  const resolves = task.resolves.length ? (
    <ul className="space-y-0.5 text-sm">
      {task.resolves.map((resolved) => (
        <li key={resolved.id} className="flex min-w-0 items-baseline gap-1.5">
          <TaskRefButton task={resolved} />
          {resolved.resolution === "duplicate" ? (
            <span className="shrink-0 text-xs text-muted-foreground">duplicate</span>
          ) : null}
        </li>
      ))}
    </ul>
  ) : null;
  if (!task.resolution) {
    return (
      <NowRow icon={<Icon />} name="Also resolved">
        {resolves}
      </NowRow>
    );
  }
  return (
    <NowRow icon={<Icon />} name={CLOSED_AS[task.resolution](task.resolvedBy !== null)}>
      {task.resolvedBy || resolves ? (
        <div className="space-y-2">
          {task.resolvedBy ? <TaskRefButton task={task.resolvedBy} /> : null}
          {resolves ? (
            <div>
              <p className="pb-0.5 text-xs text-muted-foreground">Also resolved</p>
              {resolves}
            </div>
          ) : null}
        </div>
      ) : null}
    </NowRow>
  );
}

function TaskRefButton({ task }: { task: TaskRef }) {
  const openTask = useOpenTask();
  return (
    <button
      type="button"
      onClick={() => void openTask(task.id)}
      className="flex max-w-full min-w-0 cursor-pointer items-baseline gap-1.5 rounded-sm text-start text-sm text-foreground/85 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span className="shrink-0 text-muted-foreground tabular-nums">{taskLabel(task)}</span>
      <span className="min-w-0 truncate">{task.title}</span>
    </button>
  );
}

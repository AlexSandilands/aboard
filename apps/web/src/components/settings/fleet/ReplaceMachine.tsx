import { taskLabel, type Machine, type TaskSummary } from "@repo/contracts";
import { useId, useState } from "react";
import { Button } from "~/components/ui/button";
import { useReplaceMachine } from "~/state/fleet";
import { useBoard } from "~/state/queries";
import { asSentence } from "./fleet.logic";
import { replacedTasks } from "./joinMachine.logic";
import { Callout } from "./parts";

function TaskNames({ tasks }: { tasks: readonly TaskSummary[] }) {
  return (
    <ul className="max-h-32 overflow-y-auto ps-4 text-xs text-foreground/80">
      {tasks.map((task) => (
        <li key={task.id} className="list-disc break-words">
          <span className="font-medium tabular-nums">{taskLabel(task)}</span> {task.title}
        </li>
      ))}
    </ul>
  );
}

/**
 * Asks before `machine`, a new install, takes the place of the wiped one it `replaces`: what happens to that one's tasks,
 * what can't carry over, and whether the old install is really gone, which the board can't know
 * (docs/features/fleet.md#replacing-a-machine).
 */
export function ReplaceMachineCallout({
  machine,
  onReplaced,
  onCancel,
}: {
  machine: Machine & { replaces: NonNullable<Machine["replaces"]> };
  onReplaced?: (machine: Machine) => void;
  onCancel: () => void;
}) {
  const replace = useReplaceMachine();
  const tasks = useBoard().data?.tasks;
  const [gone, setGone] = useState(false);
  const goneId = useId();
  const old = machine.replaces;
  const { started, planned } = replacedTasks(tasks ?? [], old.id);
  const why = replace.error?.message ?? old.refusal;
  return (
    <Callout tone="warning">
      <p>
        <strong className="font-semibold">Replace the old {old.name}?</strong> This machine, now {machine.name}, takes
        its name, prefix, settings and tasks. The old install can&apos;t connect to this board any more.
      </p>
      {started.length > 0 ? (
        <div className="flex flex-col gap-1">
          <p>
            These were started. They go on here on a new branch from what was last pushed, with Sail off and a flag for
            you. Work that was never pushed is lost.
          </p>
          <TaskNames tasks={started} />
        </div>
      ) : null}
      {planned.length > 0 ? (
        <div className="flex flex-col gap-1">
          <p>These weren&apos;t. They come back to the board, set to run on {old.name}, with Sail off:</p>
          <TaskNames tasks={planned} />
        </div>
      ) : null}
      {tasks && started.length + planned.length === 0 ? <p>The old {old.name} holds no unfinished tasks.</p> : null}
      <p>
        <strong className="font-semibold">You set up again</strong> each project&apos;s folder, the agents&apos; logins
        and T3 Code. They were on the old install only, and the machine&apos;s card lists what is missing.
      </p>
      <div className="flex items-start gap-2.5">
        <input
          id={goneId}
          type="checkbox"
          className="mt-0.5 size-3.5 shrink-0 cursor-pointer accent-primary"
          checked={gone}
          onChange={(e) => setGone(e.currentTarget.checked)}
        />
        <label htmlFor={goneId} className="cursor-pointer">
          The old install of {old.name} is gone, and this isn&apos;t another computer with the same name.
        </label>
      </div>
      {why ? (
        <p role="alert" className="break-words text-destructive-foreground">
          {asSentence(why)}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button
          size="xs"
          variant="destructive"
          disabled={!gone || old.refusal !== null || replace.isPending}
          onClick={() =>
            replace.mutate(
              { id: old.id, machineId: machine.id, instanceId: machine.instanceId },
              { onSuccess: onReplaced },
            )
          }
        >
          {replace.isPending ? "Replacing…" : `Replace the old ${old.name}`}
        </Button>
        <Button size="xs" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </Callout>
  );
}

/** Narrows to a machine that may be a new install of another. */
export const mayReplace = (machine: Machine): machine is Machine & { replaces: NonNullable<Machine["replaces"]> } =>
  machine.replaces !== null;

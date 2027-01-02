import {
  CLOUD_MCP_NAME,
  clampRuntimeMode,
  pastedPlanPrompt,
  planningSessionLabel,
  type AgentHarness,
  type CliEffort,
  type PlanDepth,
  type Project,
  type TaskSummary,
} from "@repo/contracts";
import { ArrowLeftIcon, ServerIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { CliModelPicker } from "~/components/models/ModelChoicePicker";
import { modelLevels } from "~/components/models/choicePicker.logic";
import { T3ModelPicker } from "~/components/models/T3ModelPicker";
import { HarnessIcon, T3Icon } from "~/components/sessions/SessionParts";
import { copyPrompt } from "~/components/task/InlineInput";
import { RunOnItems } from "~/components/task/RunOn";
import type { LaunchStatus } from "~/components/task/runOn.logic";
import { Button } from "~/components/ui/button";
import { DialogDescription, DialogHeader, DialogTitle } from "~/components/ui/dialog";
import { Menu, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { Skeleton } from "~/components/ui/skeleton";
import { toastManager } from "~/components/ui/toast";
import { ApiError } from "~/lib/api";
import { pastedMcpName } from "~/lib/serverRole";
import { useStartPlanningSession, useStartPlanningThread } from "~/state/mutations";
import { useAgentModels, usePlanningSessionOptions, usePlanningT3Options } from "~/state/queries";
import { announceStarted } from "./announceSession";
import { effortAfterModelChange } from "./cliEffort.logic";
import { emptyPickState, findModel, keepsCommandId, newLaunchIds, pickBy, syncPicks } from "./handoff.logic";
import { HandoffWhereStrip, WhereStripSeparator } from "./HandoffWhereStrip";
import { LaunchComposer } from "./LaunchComposer";
import { LaunchUnavailable, ToolbarSkeleton } from "./LaunchStates";
import { PLAN_DEPTH_TEXT } from "./planChoice.logic";
import { firstPlanMachine, planLinkedLine, planMachineOptions, type MachinePlanStart } from "./planLaunch.logic";
import { BypassCheckoutHint, SessionPermissionsPicker, usePickedPermissions } from "./SessionPermissionsPicker";
import {
  bypassInCheckout,
  detachedLine,
  emptySessionPickState,
  harnessLabel,
  modelError,
  pickSessionBy,
  syncSessionPicks,
  tmuxInfo,
  type SessionPicks,
} from "./sessionLaunch.logic";
import { SESSION_MCP } from "./sessionMcp";
import { AccessPicker, Chevron, ComposerControl } from "./T3LaunchPickers";
import { usePlanMachineFacts } from "./usePlanMachines";
import type { PlanPromptFor } from "./usePlanPrompt";

// The second step of Plan tasks (docs/features/agent-handoff.md#plan-tasks-several-tasks-at-once): the launch window of one session that plans
// every task ticked, in the project's own folder on the machine picked here. Nothing is saved onto the tasks, and
// planning writes no code, so unlike a task's own window it has no worktree, no branch and no images.

interface LaunchProps {
  project: Project;
  tasks: readonly TaskSummary[];
  /** The first message as the board writes it, until the user edits it. */
  promptFor: PlanPromptFor;
  /** The session runs: closes the dialog and clears the pick. */
  onStarted: () => void;
}

export function PlanLaunch({
  depth,
  start,
  onBack,
  ...launch
}: LaunchProps & { depth: PlanDepth; start: MachinePlanStart; onBack: () => void }) {
  // Kept here for Back: going back while one starts would lose its result, and a second could be started.
  const thread = useStartPlanningThread(launch.project.id, { silent: true });
  const session = useStartPlanningSession(launch.project.id, { silent: true });
  return (
    <>
      <DialogHeader data-plan-launch>
        <DialogTitle className="flex items-center gap-2">
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="Back to the tasks"
            className="-ms-1.5"
            disabled={thread.isPending || session.isPending}
            onClick={onBack}
          >
            <ArrowLeftIcon />
          </Button>
          {start === "t3-code" ? <T3Icon className="size-4" /> : <HarnessIcon harness={start} className="size-4" />}
          {start === "t3-code" ? "Plan in T3 Code" : `Plan in ${harnessLabel(start)}`}
        </DialogTitle>
        <DialogDescription>
          {planningSessionLabel(launch.tasks)} · {PLAN_DEPTH_TEXT[depth].label}
        </DialogDescription>
      </DialogHeader>
      <div className="px-6 pb-6">
        {start === "t3-code" ? (
          <ThreadLaunch {...launch} start={thread} />
        ) : (
          <CliLaunch {...launch} harness={start} start={session} />
        )}
      </div>
    </>
  );
}

/** The machine the session starts on: the project's own if it can, until the user picks another for this launch alone. */
function usePlanMachine(project: Project, start: MachinePlanStart) {
  const facts = usePlanMachineFacts(project, start === "t3-code");
  const options = planMachineOptions(project, facts, start);
  const [picked, setPicked] = useState<string | null>(null);
  // Kept once known, so a machine coming back doesn't move the launch under the user.
  const first = picked === null ? firstPlanMachine(options, project.runOn ?? null) : null;
  if (first !== null) setPicked(first);
  const id = picked ?? first;
  const option = options.find((o) => o.value === id);
  // One that can't be checked now is asked by the launch itself.
  const off = option?.disabled && !option.checking ? option : null;
  return { id, name: option?.label ?? null, off, options, pick: setPicked };
}

type PlanMachine = ReturnType<typeof usePlanMachine>;

/** Why nothing can start on the machine picked, for the strip's line; null when it can. */
const machineStatus = ({ off }: PlanMachine, what: "thread" | "session"): LaunchStatus | null =>
  off ? { level: "error", headline: `This ${what} can't start on ${off.label} now.`, detail: `${off.detail}.` } : null;

/** What stops the launch before its options are looked at. */
function machineBlocker(machine: PlanMachine, failed: boolean, loaded: boolean): string | null {
  if (machine.off) return machine.off.detail;
  if (machine.id === null) return "Choose a machine";
  if (loaded) return null;
  return failed ? "The launch options didn't load" : "Loading the launch options";
}

/** Where it runs: the machine, picked for this launch alone, then the project's folder there. */
function PlanWhereStrip({
  machine,
  status,
  info,
  onPick,
}: {
  machine: PlanMachine;
  status: LaunchStatus | null;
  info?: ReactNode;
  onPick: (machineId: string) => void;
}) {
  return (
    <HandoffWhereStrip status={status} info={info}>
      <Menu>
        <MenuTrigger render={<ComposerControl size="xs" aria-label="Machine" />}>
          <ServerIcon />
          {machine.name ?? "Choose a machine"}
          <Chevron />
        </MenuTrigger>
        <MenuPopup align="start" className="max-w-80 min-w-64">
          <RunOnItems
            options={machine.options}
            value={machine.id}
            onPick={(option) => option.value && option.value !== machine.id && onPick(option.value)}
          />
        </MenuPopup>
      </Menu>
      {machine.name ? (
        <>
          <WhereStripSeparator />
          <span className="truncate px-1.75 text-xs text-muted-foreground">The project&apos;s folder</span>
        </>
      ) : null}
    </HandoffWhereStrip>
  );
}

/** Copies the message for a session the user starts somewhere else, which the board doesn't link. */
const copyToPaste = (prompt: string, tasks: readonly TaskSummary[], startedIn: MachinePlanStart) =>
  copyPrompt(pastedPlanPrompt(prompt, { tasks, startedIn, mcpName: pastedMcpName() }), "planning prompt");

/** What the two kinds of window ask of their options query. */
const failureOf = (query: {
  data: unknown;
  isError: boolean;
  isFetching: boolean;
  error: Error | null;
  refetch: () => unknown;
}) =>
  // Not once there are options: a failed background refresh must not make the window look broken.
  !query.data && query.isError && !query.isFetching
    ? { message: query.error?.message ?? "", onRetry: () => void query.refetch() }
    : null;

function ThreadLaunch({
  project,
  tasks,
  promptFor,
  onStarted,
  start,
}: LaunchProps & { start: ReturnType<typeof useStartPlanningThread> }) {
  const machine = usePlanMachine(project, "t3-code");
  const query = usePlanningT3Options(project.id, machine.off ? null : machine.id);
  const options = query.data;
  const failure = failureOf(query);
  const [edited, setEdited] = useState<string | null>(null);
  // The machine that starts the thread puts in the name its agent has the board under (withBoardServerName).
  const prompt = edited ?? promptFor({ mcpName: CLOUD_MCP_NAME, startedIn: "t3-code" });
  const [pickState, setPickState] = useState(() => syncPicks(emptyPickState, options, {}, true));
  const synced = syncPicks(pickState, options, {}, true);
  if (synced !== pickState) setPickState(synced);
  const picks = options ? synced.picks : null;
  // Kept or reset together: a retry with the same pair returns the same thread.
  const [launchIds, setLaunchIds] = useState(newLaunchIds);

  const selection = picks?.selection ?? null;
  const providerOf = (instanceId: string | undefined) => options?.providers.find((p) => p.instanceId === instanceId);
  const ready = options && findModel(options, selection)?.provider.ready;
  const blocker =
    machineBlocker(machine, failure !== null, picks !== null) ?? (ready ? null : "Choose an available model");

  const submit = () => {
    if (blocker || !picks || !selection || machine.id === null || !prompt.trim() || start.isPending) return;
    start.mutate(
      {
        ...launchIds,
        machineId: machine.id,
        tasks: tasks.map((t) => t.id),
        prompt,
        modelSelection: selection,
        runtimeMode: picks.runtimeMode,
      },
      {
        onSuccess: ({ unlinked }) => {
          toastManager.add({
            type: unlinked.length > 0 ? "warning" : "success",
            title: `Started in T3 Code on ${machine.name}`,
            description: planLinkedLine(tasks, unlinked, null),
          });
          onStarted();
        },
        onError: (error) => {
          if (error instanceof ApiError && !keepsCommandId(error.details)) setLaunchIds(newLaunchIds());
          toastManager.add({ type: "error", title: "Couldn't start the thread", description: error.message });
        },
      },
    );
  };

  return (
    <LaunchComposer
      prompt={prompt}
      onPrompt={setEdited}
      onSubmit={submit}
      startLabel="Start thread"
      blocker={blocker}
      pending={start.isPending}
      toolbar={
        options && picks ? (
          <>
            <T3ModelPicker
              catalog={options}
              selection={selection}
              className="max-w-80 shrink"
              onChange={(next) =>
                setPickState((state) =>
                  pickBy(state, (current) => ({
                    ...current,
                    selection: next,
                    runtimeMode: clampRuntimeMode(current.runtimeMode, providerOf(next?.instanceId)),
                  })),
                )
              }
            />
            <AccessPicker
              provider={providerOf(selection?.instanceId)}
              value={picks.runtimeMode}
              onChange={(runtimeMode) =>
                setPickState((state) => pickBy(state, (current) => ({ ...current, runtimeMode })))
              }
            />
          </>
        ) : failure || machine.off ? null : (
          <ToolbarSkeleton />
        )
      }
    >
      <PlanWhereStrip
        machine={machine}
        status={machineStatus(machine, "thread")}
        onPick={(id) => {
          machine.pick(id);
          // Another T3 Code: its own models, and a start of its own.
          setPickState(emptyPickState);
          setLaunchIds(newLaunchIds());
        }}
      />
      {failure ? <LaunchUnavailable {...failure} onCopy={() => copyToPaste(prompt, tasks, "t3-code")} /> : null}
    </LaunchComposer>
  );
}

function CliLaunch({
  project,
  tasks,
  promptFor,
  onStarted,
  harness,
  start,
}: LaunchProps & { harness: AgentHarness; start: ReturnType<typeof useStartPlanningSession> }) {
  const machine = usePlanMachine(project, harness);
  const query = usePlanningSessionOptions(project.id, machine.off ? null : machine.id);
  const options = query.data;
  const failure = failureOf(query);
  const [edited, setEdited] = useState<string | null>(null);
  const prompt = edited ?? promptFor({ mcpName: SESSION_MCP.name, startedIn: harness });
  const [pickState, setPickState] = useState(() =>
    syncSessionPicks(emptySessionPickState, options, harness, true, null),
  );
  const synced = syncSessionPicks(pickState, options, harness, true, null);
  if (synced !== pickState) setPickState(synced);
  const picks = options ? synced.picks : null;
  const [permissions, setPermissions] = usePickedPermissions(harness);
  const scanned = useAgentModels(true);

  const cli = options?.clis.find((c) => c.harness === harness);
  const model = picks?.model.trim() ?? "";
  const levels = modelLevels(scanned.data, harness, model || null);
  const blocker =
    machineBlocker(machine, failure !== null, picks !== null) ??
    (cli?.available ? modelError(model) : (cli?.reason ?? `${harnessLabel(harness)} isn't installed`));

  const pick = (change: (picks: SessionPicks) => SessionPicks) => setPickState((state) => pickSessionBy(state, change));

  const submit = () => {
    if (blocker || !picks || machine.id === null || !prompt.trim() || start.isPending) return;
    start.mutate(
      {
        machineId: machine.id,
        tasks: tasks.map((t) => t.id),
        harness,
        prompt,
        model: model || null,
        // A model that takes no effort gets none, whatever was picked for the one before it.
        effort: levels.length > 0 ? picks.effort : null,
        permissions,
      },
      {
        onSuccess: ({ command, detached, unlinked }) => {
          announceStarted(command, {
            type: unlinked.length > 0 ? "warning" : "success",
            title: `Started ${harnessLabel(harness)} on ${detached.machine}`,
            description: `${planLinkedLine(tasks, unlinked, harness)} ${detachedLine(detached.machine, command)}`,
          });
          onStarted();
        },
        onError: (error) =>
          toastManager.add({ type: "error", title: "Couldn't start the session", description: error.message }),
      },
    );
  };

  return (
    <LaunchComposer
      prompt={prompt}
      onPrompt={setEdited}
      onSubmit={submit}
      startLabel="Start session"
      blocker={blocker}
      pending={start.isPending}
      toolbar={
        <>
          {picks ? (
            <CliModelPicker
              harness={harness}
              ariaLabel="Model"
              defaultLabel="Default model"
              model={picks.model}
              effort={picks.effort}
              className="max-w-80 shrink"
              onModel={(next, nextLevels: readonly CliEffort[]) =>
                pick((current) => ({
                  ...current,
                  model: next ?? "",
                  effort: effortAfterModelChange(current.effort, nextLevels),
                }))
              }
              onEffort={(effort) => pick((current) => ({ ...current, effort }))}
            />
          ) : failure || machine.off ? null : (
            <Skeleton shape="pill" className="mx-2.5 h-4 w-32" />
          )}
          <SessionPermissionsPicker value={permissions} onChange={setPermissions} />
        </>
      }
    >
      <PlanWhereStrip
        machine={machine}
        status={machineStatus(machine, "session")}
        info={machine.name ? tmuxInfo(machine.name) : undefined}
        onPick={(id) => {
          machine.pick(id);
          setPickState(emptySessionPickState);
        }}
      />
      {bypassInCheckout(permissions, { mode: "current" }) ? <BypassCheckoutHint planning /> : null}
      {failure ? <LaunchUnavailable {...failure} onCopy={() => copyToPaste(prompt, tasks, harness)} /> : null}
    </LaunchComposer>
  );
}

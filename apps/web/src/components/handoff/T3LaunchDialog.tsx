import {
  taskLabel,
  clampRuntimeMode,
  customHandoffWritesCode,
  isFollowUpThread,
  RUN_HERE,
  sessionWritesCode,
  customHandoffThreadTitle,
  defaultHandoffMode,
  planningSessionLabel,
  renderCustomHandoffPrompt,
  suggestEpicsPrompt,
  taskNumberList,
  approvingFrom,
  taskHandoffPrompt,
  type CustomHandoff,
  type CustomHandoffWorkspace,
  type PrFixInfo,
  type Project,
  type StartT3ThreadInput,
  type T3LaunchOptions,
  type T3LaunchSuggestion,
  type T3ModelSelection,
  type T3ThreadRef,
  type TaskSummary,
} from "@repo/contracts";
import { boardUrl } from "~/lib/boardAddress";
import { pastedMcpName } from "~/lib/serverRole";
import { AlertCircleIcon, ArrowUpIcon, LightbulbIcon } from "lucide-react";
import { useMemo, useState } from "react";
import { copyPrompt } from "~/components/task/InlineInput";
import { Button } from "~/components/ui/button";
import { Dialog, DialogDescription, DialogHeader, DialogPopup, DialogTitle } from "~/components/ui/dialog";
import { Skeleton } from "~/components/ui/skeleton";
import { Spinner } from "~/components/ui/spinner";
import { toastManager } from "~/components/ui/toast";
import { ApiError } from "~/lib/api";
import { openHref, t3LinkTargets } from "~/lib/t3Links";
import { cn } from "~/lib/utils";
import { useStartPlanningThread, useStartProjectT3Thread, useStartT3Thread } from "~/state/mutations";
import {
  useBoard,
  useFollowupEpicBranch,
  usePrFix,
  useProjectT3LaunchOptions,
  useSettings,
  useT3LaunchOptions,
  useMoveCheck,
} from "~/state/queries";
import { useDialogs } from "~/state/ui";
import {
  keepsCommandId,
  findModel,
  emptyPickState,
  pickBy,
  selectionAfterPlanToggle,
  syncPicks,
  toLaunchWorkspace,
  withTaskRefs,
  type Picks,
} from "./handoff.logic";
import { copyHandoffPrompt, copySuggestEpicsPrompt } from "./HandoffActions";
import { HandoffBadge, HandoffNote } from "./HandoffPreset";
import { AddImageControl, LaunchImageThumbs, useLaunchImages } from "./LaunchImages";
import { LaunchUnavailable, ToolbarSkeleton } from "./LaunchStates";
import { usePlanPrompt } from "./PlanTasksDialog";
import { RefPicker } from "./BranchPicker";
import { HandoffWhereStrip, WhereStripSeparator } from "./HandoffWhereStrip";
import { useHeldT3Entry } from "./useHeldT3Entry";
import { AccessPicker, ComposerControl, WorkspaceMenu } from "./T3LaunchPickers";
import { T3ModelPicker } from "~/components/models/T3ModelPicker";
import { useMovePick, useRunOn, type MovePick } from "~/components/task/RunOn";
import {
  launchElsewhere,
  moveBlocker,
  moveStartBranch,
  moveStatus,
  sessionMachine,
  withMoveT3Branch,
  type Placement,
} from "~/components/task/runOn.logic";

/**
 * What the dialog starts a thread for: a task, which the thread is linked to, a project's Suggest epics, or a plan
 * for several of a project's tasks, which the thread is linked to each of.
 */
interface LaunchSubject {
  /** Shown under the dialog's title. */
  label: string;
  /** The generated first message; `plan` is the "Plan with me" toggle where the subject has one. */
  promptFor: (plan: boolean) => string;
  planToggle: boolean;
  initialPlan: boolean;
  successDescription: string;
  copyPrompt: () => void;
  /** Offer to open the new thread: nothing on the board links to a project's thread. */
  offerOpen: boolean;
  /** An integration epic's branch, which the task's worktree starts from by default. */
  integrationBranch?: string | null;
  /** A PR's branch the thread works on ("Fix in →"): the worktree starts from it, and the dialog says when it doesn't. */
  fixBranch?: string | null;
  /** Starts in the project's checkout whatever T3's default: planning writes no code. */
  checkout?: boolean;
  /** A custom hand-off's workspace, which the dialog opens on. */
  workspace?: CustomHandoffWorkspace | null;
  /** The custom hand-off the dialog was opened from: named beside the title and under the composer. */
  handoffName?: string;
  /** The task whose machine the strip offers to choose (fleet.md#choosing-the-machine). */
  runOnTask?: TaskSummary;
  /** Where the task runs, for whether the thread can start here (launchElsewhere); absent for an epic. */
  placement?: Placement;
  /** The task's number for the hand-over warning ("#7"); a fix PR has no runOnTask but still names its task. */
  taskNumber?: string;
  /** Where a thread that writes code on a started task runs, moving the task there first (#234). */
  move?: MovePick;
  /** Told when Plan with me changes, which decides whether the thread writes code. */
  onPlanChange?: (plan: boolean) => void;
}

/** The subject's launch mutation, with its id already bound. */
interface Starter {
  isPending: boolean;
  start: (
    input: StartT3ThreadInput,
    callbacks: { onSuccess: (thread: T3ThreadRef | null) => void; onError: (error: Error) => void },
  ) => void;
}

type LaunchOptionsQuery = ReturnType<typeof useT3LaunchOptions>;

/**
 * "Start in T3 Code": a new-thread composer for a task (useDialogs().openT3Launch; with a `fixLinkId`, "Fix in →" on a
 * PR: Fix PRs' prompt for its problems, in a worktree from its branch; with a `preset`, a custom hand-off's prompt,
 * model and workspace) or for a project's Suggest epics (openProjectT3Launch).
 */
export function T3LaunchDialog() {
  const target = useDialogs((s) => s.t3Launch);
  const close = useDialogs((s) => s.closeT3Launch);
  const board = useBoard().data;
  const task = target?.kind === "task" ? board?.tasks.find((t) => t.id === target.taskId) : undefined;
  const project =
    target?.kind === "project" || target?.kind === "plan" || target?.kind === "prompt"
      ? board?.projects.find((p) => p.id === target.projectId)
      : undefined;
  return (
    <Dialog open={!!target} onOpenChange={(open) => !open && close()}>
      <DialogPopup className="max-w-220">
        {task && target?.kind === "task" ? (
          <TaskLaunch
            key={`${task.id}:${target.fixLinkId ?? ""}:${target.preset?.id ?? ""}`}
            task={task}
            fixLinkId={target.fixLinkId ?? null}
            preset={target.preset ?? null}
            onDone={close}
          />
        ) : null}
        {project && target?.kind === "project" ? (
          <ProjectLaunch key={project.id} project={project} onDone={close} />
        ) : null}
        {project && target?.kind === "prompt" ? (
          <PromptLaunch
            key={`${project.id}:${target.label}`}
            project={project}
            label={target.label}
            prompt={target.prompt}
            writesCode={target.writesCode}
            onDone={close}
          />
        ) : null}
        {project && target?.kind === "plan" ? (
          <PlanLaunch key={project.id} project={project} taskIds={target.taskIds} onDone={close} />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

function TaskLaunch({
  task,
  fixLinkId,
  preset,
  onDone,
}: {
  task: TaskSummary;
  fixLinkId: string | null;
  preset: CustomHandoff | null;
  onDone: () => void;
}) {
  const fix = usePrFix(fixLinkId);
  if (!fixLinkId) return <TaskLaunchContent task={task} fix={null} preset={preset} onDone={onDone} />;
  if (fix.data) return <TaskLaunchContent task={task} fix={fix.data} preset={null} onDone={onDone} />;
  return (
    <>
      <DialogHeader>
        <DialogTitle>Fix the PR in T3 Code</DialogTitle>
        <DialogDescription>
          {taskLabel(task)} {task.title}
        </DialogDescription>
      </DialogHeader>
      <div className="px-6 pb-6">
        {fix.isError ? (
          <div className="flex flex-col gap-3 rounded-xl border border-border bg-card/40 p-4 text-sm">
            <p className="flex items-start gap-2">
              <AlertCircleIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
              <span>{fix.error.message}</span>
            </p>
            <div className="flex gap-2">
              <Button size="sm" variant="outline" onClick={() => void fix.refetch()}>
                Retry
              </Button>
            </div>
          </div>
        ) : (
          <Skeleton shape="card" className="h-40 w-full" />
        )}
      </div>
    </>
  );
}

function TaskLaunchContent({
  task,
  fix,
  preset,
  onDone,
}: {
  task: TaskSummary;
  fix: PrFixInfo | null;
  /** The custom hand-off the dialog opens on: its prompt, and its model and workspace picked. */
  preset: CustomHandoff | null;
  onDone: () => void;
}) {
  // An epic's thread orchestrates its tasks, which carry the plans, so it has no "Plan with me"; nor has a follow-up on
  // a Done task, whose work is finished.
  const epic = task.kind === "epic";
  const followup = defaultHandoffMode(task) === "followup";
  // Whether the thread writes code, which decides whether the strip can move a started task for it (#234).
  const [planning, setPlanning] = useState(() => !fix && !preset && defaultHandoffMode(task) === "plan");
  const kind = fix ? "fix" : epic ? "orchestrate" : followup ? "followup" : planning ? "plan" : "work";
  // A plain thread on a task in Review or Done goes as a follow-up (the starter below sends `followUp`), which writes
  // no code: no move is offered for it, as the board wouldn't move the task for it (#234).
  const followUpThread = isFollowUpThread(task.status, !fix && !epic);
  const move = useMovePick(
    task,
    !followUpThread && (preset ? customHandoffWritesCode(preset) : sessionWritesCode(kind)),
  );
  // A hand-off's options start on its model rather than the task's; a move's are the new machine's T3 Code.
  const options = useT3LaunchOptions(task.id, preset?.id, move.moveTo);
  const modelSettings = useSettings().data;
  const mutation = useStartT3Thread({ silent: true });
  const epicBranch = useFollowupEpicBranch(task);
  const { placement } = useRunOn(task);
  // The start approves the task as it was when the dialog opened (cortex.md#approval): one an agent changed meanwhile is
  // refused.
  const [read] = useState(task.gate?.version);
  const approving = approvingFrom(read, task.gate?.version);
  const where = epic
    ? {}
    : {
        runOnTask: fix && !move.offered ? undefined : task,
        placement,
        taskNumber: taskLabel(task),
        move,
        onPlanChange: setPlanning,
      };
  const base: LaunchSubject = fix
    ? {
        label: `Fix PR #${fix.number} · ${taskLabel(task)} ${task.title}`,
        promptFor: () => fix.prompt,
        planToggle: false,
        initialPlan: false,
        successDescription: `${taskLabel(task)} is linked to the new thread, which works on ${fix.branch}.`,
        copyPrompt: () => copyPrompt(fix.prompt, "fix prompt"),
        offerOpen: false,
        integrationBranch: fix.branch,
        fixBranch: fix.branch,
      }
    : preset
      ? {
          label: `${taskLabel(task)} ${task.title}`,
          // The hand-off's own text: it has no planning variant, so there is no Plan with me.
          promptFor: () => renderCustomHandoffPrompt(preset, task, boardUrl(), pastedMcpName()),
          planToggle: false,
          initialPlan: false,
          successDescription: `${taskLabel(task)} is linked to the new thread.`,
          copyPrompt: () => copyPrompt(renderCustomHandoffPrompt(preset, task, boardUrl(), pastedMcpName()), "prompt"),
          offerOpen: false,
          integrationBranch: task.integrationBranch,
          workspace: preset.workspace,
          handoffName: preset.name,
        }
      : {
          label: `${taskLabel(task)} ${task.title}`,
          promptFor: (plan) =>
            taskHandoffPrompt({
              task,
              boardUrl: boardUrl(),
              mode: epic ? "orchestrate" : followup ? "followup" : plan ? "plan" : "work",
              linkedThread: true,
              epicBranch,
              // A T3 Code thread runs on the user's own setup.
              mcpName: pastedMcpName(),
            }),
          planToggle: !epic && !followup,
          // An epic has no suggested model, so it starts on T3's default model, which is also what planning uses.
          initialPlan: defaultHandoffMode(task) === "plan",
          successDescription: `${taskLabel(task)} is linked to the new thread.`,
          copyPrompt: () => copyHandoffPrompt(task, defaultHandoffMode(task), modelSettings, epicBranch),
          offerOpen: false,
          // A follow-up starts where the code is: the epic's branch while it's only there, else the default branch.
          integrationBranch: epic ? null : followup ? epicBranch : task.integrationBranch,
        };
  const subject: LaunchSubject = { ...base, ...where };
  const starter: Starter = {
    isPending: mutation.isPending,
    start: (input, { onSuccess, onError }) =>
      mutation.mutate(
        // A plain launch on finished work is to ask about it (a follow-up); a PR fix or an epic's thread does work.
        {
          taskId: task.id,
          ...input,
          ...(fix || epic ? {} : { followUp: true }),
          ...(move.moveTo ? { moveTo: move.moveTo } : {}),
          ...(approving ? { approving } : {}),
          // Named after the hand-off, as a thread it starts without the dialog is.
          ...(preset && !fix ? { title: customHandoffThreadTitle(preset, task) } : {}),
        },
        { onSuccess: (link) => onSuccess(link.kind === "t3_thread" ? link.ref : null), onError },
      ),
  };
  return <LaunchContent subject={subject} options={options} starter={starter} onDone={onDone} />;
}

function ProjectLaunch({ project, onDone }: { project: Project; onDone: () => void }) {
  const options = useProjectT3LaunchOptions(project.id);
  const mutation = useStartProjectT3Thread({ silent: true });
  const subject: LaunchSubject = {
    label: `Suggest epics for ${project.title}`,
    promptFor: () => suggestEpicsPrompt({ project, boardUrl: boardUrl(), mcpName: pastedMcpName() }),
    planToggle: false,
    initialPlan: false,
    successDescription: `The new thread will propose epics for ${project.title}.`,
    copyPrompt: () => copySuggestEpicsPrompt(project),
    offerOpen: true,
  };
  const starter: Starter = {
    isPending: mutation.isPending,
    start: (input, callbacks) => mutation.mutate({ projectId: project.id, ...input }, callbacks),
  };
  return <LaunchContent subject={subject} options={options} starter={starter} onDone={onDone} />;
}

/** Ask an agent on Settings → Sail: the board's prompt in a new thread in the project, which can be edited first. */
function PromptLaunch({
  project,
  label,
  prompt,
  writesCode,
  onDone,
}: {
  project: Project;
  label: string;
  prompt: string;
  /** A prompt that may change the repo (fixing a run) starts where T3 would by default; a draft needs no worktree. */
  writesCode: boolean;
  onDone: () => void;
}) {
  const options = useProjectT3LaunchOptions(project.id);
  const mutation = useStartProjectT3Thread({ silent: true });
  const subject: LaunchSubject = {
    label: `${label} · ${project.title}`,
    promptFor: () => prompt,
    planToggle: false,
    initialPlan: false,
    successDescription: writesCode
      ? "The agent will look into it and tell you what it found."
      : "Anything it drafts waits for your review on the Sail page.",
    copyPrompt: () => copyPrompt(prompt, "prompt"),
    offerOpen: true,
    // A draft is saved on the board and writes no code, so it needs no worktree.
    checkout: !writesCode,
  };
  const starter: Starter = {
    isPending: mutation.isPending,
    start: (input, callbacks) => mutation.mutate({ projectId: project.id, ...input }, callbacks),
  };
  return <LaunchContent subject={subject} options={options} starter={starter} onDone={onDone} />;
}

function PlanLaunch({ project, taskIds, onDone }: { project: Project; taskIds: string[]; onDone: () => void }) {
  const options = useProjectT3LaunchOptions(project.id);
  const boardTasks = useBoard().data?.tasks;
  const mutation = useStartPlanningThread({ silent: true });
  // Read once: the prompt names these tasks, whatever happens to the board while the dialog is open.
  const [tasks] = useState(() => taskIds.flatMap((id) => boardTasks?.find((t) => t.id === id) ?? []));
  const promptFor = usePlanPrompt(project, tasks);
  const subject: LaunchSubject = {
    label: `${planningSessionLabel(tasks)} · ${project.title}`,
    promptFor: () => promptFor(true),
    planToggle: false,
    initialPlan: true,
    successDescription: `${taskNumberList(tasks)} ${tasks.length === 1 ? "is" : "are"} linked to the new thread.`,
    copyPrompt: () => copyPrompt(promptFor(false), "planning prompt"),
    offerOpen: true,
    checkout: true,
  };
  const starter: Starter = {
    isPending: mutation.isPending,
    start: (input, { onSuccess, onError }) =>
      mutation.mutate(
        { projectId: project.id, taskIds: tasks.map((t) => t.id), ...input },
        {
          onSuccess: (links) => {
            const link = links[0];
            onSuccess(link?.kind === "t3_thread" ? link.ref : null);
          },
          onError,
        },
      ),
  };
  return <LaunchContent subject={subject} options={options} starter={starter} onDone={onDone} />;
}

function LaunchContent({
  subject,
  options,
  starter,
  onDone,
}: {
  subject: LaunchSubject;
  options: LaunchOptionsQuery;
  starter: Starter;
  onDone: () => void;
}) {
  return (
    <>
      <DialogHeader>
        <DialogTitle className="flex flex-wrap items-center gap-2">
          {subject.fixBranch ? "Fix the PR in T3 Code" : "Start in T3 Code"}
          {subject.handoffName ? <HandoffBadge name={subject.handoffName} /> : null}
        </DialogTitle>
        <DialogDescription>{subject.label}</DialogDescription>
      </DialogHeader>
      <div className="px-6 pb-6">
        {/* One element while the options load, fail and arrive, so what is typed meanwhile is kept. */}
        <Composer
          subject={subject}
          options={options.data}
          // Not once there are options: a failed background refresh must not make the dialog look broken.
          failure={
            !options.data && options.isError && !options.isFetching
              ? { message: options.error.message, onRetry: () => void options.refetch() }
              : null
          }
          starter={starter}
          onDone={onDone}
        />
      </div>
    </>
  );
}

function Composer({
  subject,
  options: loaded,
  failure,
  starter,
  onDone,
}: {
  subject: LaunchSubject;
  /** Undefined while they load: the prompt can be edited meanwhile, the rest waits for them. */
  options: T3LaunchOptions | undefined;
  /** Set when loading them failed: shown under the composer, which stays so the prompt isn't lost. */
  failure: { message: string; onRetry: () => void } | null;
  starter: Starter;
  onDone: () => void;
}) {
  const { promptFor } = subject;
  // The task's branches pinned, with their worktrees on T3's refs. A PR fix works on the PR's branch, so it has none.
  const fixing = !!subject.fixBranch;
  // A thread that writes code on a started task runs where the strip's pick is, moving the task there (#234). It
  // carries on from the branch the move check found (it reads the machine with the code), else the links' first.
  const move = subject.move;
  const check = useMoveCheck(move?.moveTo && subject.runOnTask ? subject.runOnTask : null, move?.moveTo ?? null, "t3");
  const moveBranch =
    move?.moveTo && !fixing
      ? // Once checked, its answer stands, none included: that machine names only a branch origin has.
        check.data
        ? check.data.branch
        : moveStartBranch(loaded?.taskBranches)
      : null;
  const options = useMemo(
    () =>
      loaded
        ? fixing
          ? { ...loaded, taskBranches: [] }
          : withTaskRefs(withMoveT3Branch(loaded, moveBranch) ?? loaded)
        : undefined,
    [loaded, fixing, moveBranch],
  );
  const subjectFor = useMemo(
    () => (moveBranch ? { ...subject, integrationBranch: moveBranch } : subject),
    [subject, moveBranch],
  );
  const [planWithMe, setPlanWithMe] = useState(subject.initialPlan);
  // Where the thread starts (fleet.md#choosing-the-machine): a Backlog task set to run on another machine is
  // handed to it first; a Planned one is only planned here.
  const moveLine =
    move?.moveTo && subject.taskNumber
      ? moveStatus(
          { data: check.data, pending: check.isPending, error: check.error?.message ?? null },
          "t3",
          subject.taskNumber,
          move.fromName,
        )
      : null;
  const placed = move?.offered
    ? { blocker: moveBlocker(moveLine), status: moveLine }
    : subject.placement
      ? launchElsewhere(subject.placement, planWithMe, "t3", subject.taskNumber)
      : { blocker: null, status: null };
  // A thread for a held task, or a Backlog task handed over at launch, starts in that machine's T3 Code, which must have
  // the project's checkout there. When loading the options already failed with the machine's own refusal (and its
  // Retry), that says it: the strip doesn't repeat it. A move's thread starts on the machine picked.
  const sessionOn =
    move?.offered && move.moveTo
      ? move.moveTo === RUN_HERE
        ? null
        : { machineId: move.moveTo, machineName: move.toName ?? "the machine" }
      : subject.placement
        ? sessionMachine(subject.placement)
        : null;
  const heldEntry = useHeldT3Entry({ hold: sessionOn, projectId: subject.runOnTask?.projectId ?? "" });
  const elsewhere =
    heldEntry && !heldEntry.enabled && heldEntry.reason && !failure
      ? {
          blocker: `${heldEntry.reason}.`,
          status: {
            level: "error" as const,
            headline: `This thread can't start on ${sessionOn?.machineName ?? "the machine"} yet.`,
            detail: `${heldEntry.reason}.`,
          },
        }
      : placed;
  const [prompt, setPrompt] = useState(() => promptFor(planWithMe));
  // The choices start from the options. The dialog may open on cached ones that a refresh then changes (the task's
  // model, say), so until the user picks something they follow the newest; after that a refresh never moves them.
  const [pickState, setPickState] = useState(() => syncPicks(emptyPickState, options, subjectFor, planWithMe));
  const synced = syncPicks(pickState, options, subjectFor, planWithMe);
  if (synced !== pickState) setPickState(synced);
  const picks = synced.picks;
  const ready = options && picks ? { options, ...picks } : null;
  // Kept or reset together: a retry with the same pair returns the same thread, images and all.
  const [launchIds, setLaunchIds] = useState(newLaunchIds);
  const images = useLaunchImages();
  const t3 = useBoard().data?.integrations.t3;
  const settings = useSettings().data;

  const selection = ready?.selection ?? null;
  const provider = options?.providers.find((p) => p.instanceId === selection?.instanceId);
  const workspace = ready ? toLaunchWorkspace(ready.options, ready.choice) : null;
  // The move's warning says the thread carries on from the task's branch only while the workspace starts there.
  const status =
    move?.moveTo && moveLine?.level === "warning" && workspace && subject.taskNumber
      ? moveStatus(
          { data: check.data, pending: check.isPending, error: check.error?.message ?? null },
          "t3",
          subject.taskNumber,
          move.fromName,
          workspace.mode === "current"
            ? null
            : workspace.mode === "new_worktree"
              ? workspace.baseRef
              : workspace.branch,
        )
      : elsewhere.status;
  const model = options ? findModel(options, selection) : undefined;
  const blocker = !ready
    ? failure
      ? "The launch options didn't load"
      : "Loading the launch options"
    : !selection || !model?.provider.ready
      ? "Choose an available model"
      : !workspace
        ? "Choose a branch"
        : subject.fixBranch && workspace.mode !== "new_worktree"
          ? // The prompt has the agent fast-forward its branch to the PR's: that must never move one of yours.
            "Fix the PR in a new worktree, not in your checkout"
          : (elsewhere.blocker ?? images.blocker);

  const withModel = (current: Picks, next: T3ModelSelection | null): Picks => ({
    ...current,
    selection: next,
    runtimeMode: clampRuntimeMode(
      current.runtimeMode,
      options?.providers.find((p) => p.instanceId === next?.instanceId),
    ),
  });
  const pick = (patch: Partial<Picks>) =>
    setPickState((state) => pickBy(state, (current) => ({ ...current, ...patch })));
  const pickModel = (next: T3ModelSelection | null) =>
    setPickState((state) => pickBy(state, (c) => withModel(c, next)));

  const togglePlan = () => {
    const next = !planWithMe;
    // Swap the generated prompt and the mode's model, but never discard the user's own choices.
    if (prompt === promptFor(planWithMe)) setPrompt(promptFor(next));
    // Still loading: the model is chosen from the options when they arrive, for the mode the dialog is then in.
    if (ready) {
      const nextModel = selectionAfterPlanToggle(ready.options, ready.selection, next);
      setPickState((state) => (state.picks ? { ...state, picks: withModel(state.picks, nextModel) } : state));
    }
    setPlanWithMe(next);
    subject.onPlanChange?.(next);
  };

  const submit = () => {
    if (blocker || !ready || !selection || !workspace || !prompt.trim()) return;
    starter.start(
      {
        ...launchIds,
        prompt,
        ...(images.ids.length > 0 ? { attachmentIds: images.ids } : {}),
        modelSelection: selection,
        runtimeMode: ready.runtimeMode,
        workspace,
      },
      {
        onSuccess: (thread) => {
          const open = subject.offerOpen && t3 && thread ? t3LinkTargets(thread, t3, settings).primary : null;
          toastManager.add({
            type: "success",
            title: "Started in T3 Code",
            description: subject.successDescription,
            ...(open ? { actionProps: { children: "Open thread", onClick: () => openHref(open.href) } } : {}),
          });
          onDone();
        },
        onError: (error) => {
          if (error instanceof ApiError && !keepsCommandId(error.details)) setLaunchIds(newLaunchIds());
          toastManager.add({ type: "error", title: "Couldn't start the thread", description: error.message });
        },
      },
    );
  };

  return (
    <form
      className="flex flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <div className="relative z-10 rounded-2xl border border-border bg-card shadow-sm/5">
        <textarea
          value={prompt}
          onChange={(event) => setPrompt(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              submit();
            }
          }}
          {...images.handlers}
          aria-label="First message"
          className="field-sizing-content mx-2 mt-2 block max-h-72 min-h-26 w-[calc(100%-1rem)] resize-none bg-transparent px-3 pt-2 pb-2 text-sm leading-relaxed outline-none placeholder:text-muted-foreground"
        />
        <LaunchImageThumbs state={images} />
        {/* Wraps on a phone, where not even the shortest model name leaves room for the rest. */}
        <div className="flex min-w-0 items-center gap-1 px-3 pb-3 max-sm:flex-wrap">
          {ready ? (
            <>
              {/* The one toolbar control that may shrink, so the submit arrow is never pushed past the composer's edge. */}
              <T3ModelPicker
                catalog={ready.options}
                selection={ready.selection}
                className="max-w-80 shrink"
                onChange={pickModel}
              />
              <AccessPicker
                provider={provider}
                value={ready.runtimeMode}
                onChange={(runtimeMode) => pick({ runtimeMode })}
              />
            </>
          ) : failure ? null : (
            <ToolbarSkeleton />
          )}
          {subject.planToggle ? (
            <ComposerControl
              aria-pressed={planWithMe}
              onClick={togglePlan}
              title="The agent shapes the plan with you before any code is written"
            >
              <LightbulbIcon />
              <span>Plan with me</span>
            </ComposerControl>
          ) : null}
          <div className="ms-auto flex shrink-0 items-center gap-1.5">
            <AddImageControl state={images} />
            <button
              type="submit"
              aria-label="Start thread"
              title={blocker ?? "Start thread (Ctrl+Enter)"}
              disabled={!!blocker || starter.isPending || !prompt.trim()}
              className={cn(
                "flex size-8 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground outline-none transition-opacity hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40",
              )}
            >
              {starter.isPending ? <Spinner className="size-4" /> : <ArrowUpIcon className="size-4" />}
            </button>
          </div>
        </div>
      </div>
      <HandoffWhereStrip runOnTask={subject.runOnTask} status={status} move={subject.move}>
        {ready ? (
          <>
            <WorkspaceMenu options={ready.options} choice={ready.choice} onChange={(choice) => pick({ choice })} />
            <WhereStripSeparator />
            <RefPicker options={ready.options} choice={ready.choice} onChange={(choice) => pick({ choice })} />
          </>
        ) : failure ? null : (
          <>
            <Skeleton className="my-1 h-4 w-28" />
            <WhereStripSeparator />
            <Skeleton className="my-1 h-4 w-36" />
          </>
        )}
      </HandoffWhereStrip>
      {failure && !options ? (
        // Copies what is in the box, edits included.
        <LaunchUnavailable
          message={failure.message}
          onRetry={failure.onRetry}
          onCopy={() => copyPrompt(prompt, "prompt")}
        />
      ) : null}
      {subject.fixBranch ? (
        <FixBranchNote
          branch={subject.fixBranch}
          startsFrom={workspace?.mode === "new_worktree" ? workspace.baseRef : null}
        />
      ) : null}
      {options?.suggestion ? (
        <SuggestionNote suggestion={options.suggestion} planWithMe={planWithMe} handoffName={subject.handoffName} />
      ) : null}
      {subject.handoffName ? <HandoffNote name={subject.handoffName} /> : null}
    </form>
  );
}

/** The ids a launch is sent with; T3 de-duplicates by the command and files uploaded images under the thread. */
const newLaunchIds = () => ({ commandId: crypto.randomUUID(), threadId: crypto.randomUUID() });

/**
 * Says the thread works on a PR's branch, and warns when its worktree doesn't start from it (T3 listed no such ref, or
 * another was chosen): the prompt then has the agent fetch and fast-forward, and the push is refused if it can't.
 */
function FixBranchNote({ branch, startsFrom }: { branch: string; startsFrom: string | null }) {
  const onBranch = startsFrom === branch || startsFrom === `origin/${branch}`;
  return (
    <p className="mt-2 px-1 text-xs text-muted-foreground">
      <span className="font-medium text-foreground">Works on the PR's branch {branch}</span>
      {onBranch ? " · the worktree starts from it." : null}
      {onBranch ? null : (
        <span className="block text-warning">
          The worktree doesn't start from it: pick origin/{branch} as the branch, or the agent has to fetch it first.
        </span>
      )}
    </p>
  );
}

/** The task's model (a custom model its label picks, else its suggested tier), and whether the dialog is using it. */
function SuggestionNote({
  suggestion,
  planWithMe,
  handoffName,
}: {
  suggestion: T3LaunchSuggestion;
  planWithMe: boolean;
  /** The custom hand-off the dialog opened from, whose model the suggestion is when it picked one. */
  handoffName?: string | undefined;
}) {
  const fromHandoff = handoffName && suggestion.source === "automation";
  const status = planWithMe
    ? "Not used while planning."
    : suggestion.unavailable
      ? `${suggestion.unavailable} Using T3's default instead.`
      : null;
  return (
    <p className="mt-2 px-1 text-xs text-muted-foreground">
      <span className="font-medium text-foreground">
        {fromHandoff
          ? `Model: ${suggestion.tier ? `${suggestion.name} tier` : suggestion.name}, from the hand-off`
          : suggestion.source === "label"
            ? `Model: ${suggestion.name}, from label ${suggestion.label}`
            : `Suggested model: ${suggestion.tier ?? suggestion.name}`}
      </span>
      {suggestion.reason ? ` · ${suggestion.reason}` : null}
      {status ? (
        <span className={cn("block", !planWithMe && suggestion.unavailable && "text-warning")}>{status}</span>
      ) : null}
    </p>
  );
}

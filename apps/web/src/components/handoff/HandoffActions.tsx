import {
  AGENT_HARNESSES,
  BRAND,
  defaultHandoffMode,
  suggestEpicsPrompt,
  taskHandoffPrompt,
  taskReferenceLine,
  type AppSettings,
  PLAN_DEPTHS,
  type HandoffMode,
  type PlanDepth,
  type Project,
  type TaskSummary,
  type TargetFields,
} from "@repo/contracts";
import { boardUrl } from "~/lib/boardAddress";
import { pastedMcpName } from "~/lib/serverRole";
import {
  ChevronDownIcon,
  ClipboardCopyIcon,
  LightbulbIcon,
  ListTodoIcon,
  SparklesIcon,
  SquareTerminalIcon,
  TerminalIcon,
} from "lucide-react";
import { useState, type ReactNode, type SyntheticEvent } from "react";
import { linkHandlers } from "~/components/board/CardLinks";
import { Button } from "~/components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "~/components/ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { T3Icon, useTaskHandoffClis } from "~/components/sessions/SessionParts";
import { copyPrompt } from "~/components/task/InlineInput";
import { useRunOn } from "~/components/task/RunOn";
import { boardPicksBy, sessionMachine } from "~/components/task/runOn.logic";
import { CustomHandoffItems } from "./CustomHandoffMenu";
import { cloudThreadHint, customHandoffStarts } from "./cloudRunner.logic";
import { t3InMenus } from "./machineT3.logic";
import { useHeldT3Entry } from "./useHeldT3Entry";
import {
  PrefetchSessionLaunchOptions,
  PrefetchT3LaunchOptions,
  useKeepLaunchOptionsWarm,
  usePrefetchLaunchOptionsOnHover,
} from "./LaunchPrefetch";
import { offeredLaunchDialogs } from "./launchPrefetch.logic";
import { PLAN_DEPTH_TEXT } from "./planChoice.logic";
import { heldHandoffClis } from "./handoff.logic";
import { noPlanMachine, planStartOff } from "./planLaunch.logic";
import { lastPlanDepth } from "./PlanPicker";
import { usePlanMachineFacts } from "./usePlanMachines";
import { SessionLaunchItems } from "./SessionLaunchItems";
import { cn } from "~/lib/utils";
import {
  useBoardSelect,
  useFollowupCodeBranch,
  useMachinePickPreview,
  usePlannedPick,
  useSettings,
} from "~/state/queries";
import { useFleetLoaded } from "~/state/fleet";
import { useBoardPick, useDialogs, usePlanDepth, type PlanStart } from "~/state/ui";
import { pickedAmong, plannableTasks } from "~/components/board/boardSelection.logic";

type Variant = "card" | "panel";

const chipClassName =
  "inline-flex h-5 shrink-0 items-center gap-1 rounded-md px-1 text-xs font-medium text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-accent";

/** Controls inside a card must not open the panel or start a drag; portalled popups bubble through React too. */
const stop = (event: SyntheticEvent) => event.stopPropagation();
const cardHandlers = { onClick: stop, onPointerDown: stop, onKeyDown: stop };

/**
 * `modelSettings` names the task's model in a work prompt (a custom model its label picks, else its tier's); without it
 * the line shows the bare tier.
 */
function copyHandoffPrompt(
  task: Pick<TaskSummary, "id" | "number" | "title" | "suggestedModel"> &
    Partial<Pick<TaskSummary, "labels" | "kind" | "blocked" | "delivery" | "parent" | "links" | "status">> &
    TargetFields,
  mode: HandoffMode,
  modelSettings: Pick<AppSettings, "modelTiers" | "modelProfiles"> | undefined,
  /** For a follow-up: the epic's branch while the task's code is only there (see useFollowupCodeBranch in state/queries). */
  codeBranch: string | null = null,
  planDepth?: PlanDepth,
) {
  const prompt = taskHandoffPrompt({
    task,
    boardUrl: boardUrl(),
    mode,
    planDepth,
    codeBranch,
    mcpName: pastedMcpName(),
    ...(modelSettings ? { modelTiers: modelSettings.modelTiers, modelProfiles: modelSettings.modelProfiles } : {}),
  });
  copyPrompt(
    prompt,
    planDepth === "quick"
      ? "quick plan prompt"
      : mode === "plan"
        ? "planning prompt"
        : mode === "orchestrate"
          ? "orchestrating prompt"
          : mode === "followup"
            ? "follow-up prompt"
            : "prompt",
  );
}

/** Copies the project's "Suggest epics" prompt (see suggestEpicsPrompt). */
export function copySuggestEpicsPrompt(project: Pick<Project, "id" | "title">) {
  copyPrompt(suggestEpicsPrompt({ project, boardUrl: boardUrl(), mcpName: pastedMcpName() }), "prompt");
}

/**
 * The lane header's "Suggest epics": hands the project's open tasks to an agent that proposes epics to group them,
 * as a prompt to paste.
 */
export function SuggestEpicsMenu({ project }: { project: Project }) {
  return (
    <Menu>
      <Tooltip>
        <TooltipTrigger
          render={
            <MenuTrigger
              render={<Button variant="ghost-muted" size="icon-xs" aria-label={`Suggest epics for ${project.title}`} />}
            />
          }
        >
          <SparklesIcon />
        </TooltipTrigger>
        <TooltipPopup>Suggest epics</TooltipPopup>
      </Tooltip>
      <MenuPopup align="start">
        <MenuItem onClick={() => copySuggestEpicsPrompt(project)}>
          <ClipboardCopyIcon />
          Copy prompt to suggest epics
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

/**
 * The lane header's "Plan tasks…": one session that walks the user through a plan for each of several of the
 * project's tasks, on a machine or from a prompt to paste. It opens the picker of the tasks
 * (PlanTasksDialog), with the cards Ctrl/⌘-clicked in this lane ticked; their count shows on the button.
 */
export function PlanTasksMenu({ project }: { project: Project }) {
  const pickedIds = useBoardPick((s) => s.picked);
  const picked =
    useBoardSelect((board) =>
      pickedIds.length ? pickedAmong(pickedIds, plannableTasks(board.tasks, project.id)).length : 0,
    ) ?? 0;
  return (
    <Menu>
      <Tooltip>
        <TooltipTrigger
          render={
            <MenuTrigger
              render={
                <Button
                  variant="ghost-muted"
                  size={picked ? "xs" : "icon-xs"}
                  aria-label={`Plan tasks in ${project.title}${picked ? ` (${picked} picked)` : ""}`}
                />
              }
            />
          }
        >
          <ListTodoIcon />
          {picked ? <span className="tabular-nums">{picked}</span> : null}
        </TooltipTrigger>
        <TooltipPopup>Plan tasks… (Ctrl/⌘-click cards to pick them)</TooltipPopup>
      </Tooltip>
      <MenuPopup align="start">
        <PlanTasksMenuItems project={project} />
      </MenuPopup>
    </Menu>
  );
}

/**
 * How to start the planning session, on a machine or from a copied prompt; shared by the lane button and the card menu's
 * bulk Plan with an agent. Each opens the picker of the tasks.
 */
export function PlanTasksMenuItems({ project }: { project: Project }) {
  const open = (start: PlanStart) => useDialogs.getState().openPlanPicker(project.id, start);
  const settings = useSettings().data;
  const t3 = t3InMenus(settings);
  const facts = usePlanMachineFacts(project, t3);
  const loaded = useFleetLoaded();
  const hint = loaded ? noPlanMachine(project, facts) : null;
  const t3Off = t3 ? planStartOff(project, facts, "t3-code") : null;
  const clis = heldHandoffClis(settings, undefined).map(({ harness }) => ({
    harness,
    unavailable: planStartOff(project, facts, harness),
  }));
  return (
    <>
      {hint ? (
        <>
          {t3 ? <UnavailableItem icon={<T3Icon className="size-4.5 sm:size-4" />} label="New T3 Code thread…" /> : null}
          <UnavailableItem icon={<SquareTerminalIcon />} label="New CLI session…" />
          <HandoffHint hint={hint} />
        </>
      ) : (
        <>
          {t3 ? (
            <MenuItem disabled={t3Off !== null} onClick={() => open("t3-code")}>
              <T3Icon className={cn("size-4.5 sm:size-4", t3Off && "self-start")} />
              <span className="flex min-w-0 flex-col">
                <span>New T3 Code thread…</span>
                {t3Off ? (
                  <span className="max-w-72 text-xs whitespace-normal text-muted-foreground">{t3Off}.</span>
                ) : null}
              </span>
            </MenuItem>
          ) : null}
          <SessionLaunchItems
            clis={clis}
            machine={null}
            label={(harness) => `New ${AGENT_HARNESSES[harness].label} session…`}
            onPick={open}
          />
        </>
      )}
      <MenuSeparator />
      <MenuItem onClick={() => open("copy")}>
        <ClipboardCopyIcon />
        Copy planning prompt…
      </MenuItem>
    </>
  );
}

/**
 * "New T3 Code thread on <machine>…" for a task a machine holds: off, with why, until that machine's T3 Code has the
 * project's checkout there (fleet.md#its-project-in-t3-code).
 */
function HeldT3Item({ task, on }: { task: TaskSummary; on: { machineId: string; machineName: string } }) {
  const entry = useHeldT3Entry({ hold: on, projectId: task.projectId });
  const name = on.machineName;
  return (
    <>
      {entry?.enabled ? <PrefetchT3LaunchOptions taskId={task.id} /> : null}
      <MenuItem disabled={!entry?.enabled} onClick={() => useDialogs.getState().openT3Launch(task.id)}>
        <T3Icon className="size-4.5 self-start sm:size-4" />
        <span className="flex min-w-0 flex-col">
          <span>New T3 Code thread on {name}…</span>
          {entry?.reason ? (
            <span className="max-w-72 text-xs whitespace-normal text-muted-foreground">{entry.reason}.</span>
          ) : null}
        </span>
      </MenuItem>
    </>
  );
}

/** A thread or session that can't start yet: greyed, with why said once under them (HandoffHint). */
function UnavailableItem({ icon, label }: { icon: ReactNode; label: string }) {
  return (
    <MenuItem disabled>
      {icon}
      {label}
    </MenuItem>
  );
}

function HandoffHint({ hint }: { hint: string }) {
  return <p className="max-w-72 px-2 pb-1.5 text-xs text-muted-foreground">{hint}.</p>;
}

/** Copies a short pointer to the task (see taskReferenceLine), for a new session on any task status. */
export function copyTaskReference(task: Pick<TaskSummary, "id" | "number" | "title">) {
  copyPrompt(taskReferenceLine({ task, boardUrl: boardUrl(), mcpName: pastedMcpName() }), `${BRAND.id} link`);
}

/**
 * What HandoffMenu offers for a task, and where a session on it would start. `ask` what a panel asks of the machine;
 * `askPick` false for a card's closed menu, which is there for every task on the board: it asks nothing for its own.
 */
function useHandoffOffer(task: TaskSummary, canStartT3: boolean, ask: boolean, askPick = true) {
  const modelSettings = useSettings().data;
  // A thread or session on a task a machine holds, or that a Backlog task is handed to at launch, starts on that machine:
  // its T3 Code and its CLIs (ADR 0020).
  const runOn = useRunOn(task);
  // On Any machine a session goes to the machine the board would pick now; the launch picks again (ADR 0039).
  const picksBy = boardPicksBy(runOn.placement);
  const cardPick = usePlannedPick(task.id, task.status === "planned" ? picksBy : null);
  const anyPick = useMachinePickPreview(task.id, askPick ? picksBy : null).data ?? cardPick;
  const sessionOn = sessionMachine(runOn.placement, anyPick);
  // A session starts only on that machine, which starts it by itself in tmux there.
  const { clis: taskClis, machine } = useTaskHandoffClis({ hold: sessionOn });
  // What custom hand-offs and the prefetch go by: the CLIs a session can start in.
  const sessionClis = taskClis.filter((cli) => !cli.unavailable).map((cli) => cli.harness);
  // A held task's thread starts in its machine's T3 Code, whatever the board's own (HeldT3Item).
  const t3Menus = t3InMenus(modelSettings);
  const heldT3On = sessionOn && t3Menus ? sessionOn : null;
  // The panel asks the machine whether its T3 Code can start the thread; a card only reads an answer already cached
  // (its open menu asks, through HeldT3Item).
  const heldT3 = useHeldT3Entry({ hold: heldT3On, projectId: task.projectId }, ask);
  // The dialogs this menu offers, which are the ones loaded ahead of a click.
  const offered = offeredLaunchDialogs({ canStartT3, heldT3: heldT3On ? heldT3 : null, sessionClis });
  return {
    modelSettings,
    runOn,
    anyPick,
    sessionOn,
    taskClis,
    machine,
    sessionClis,
    t3Menus,
    heldT3On,
    heldT3,
    offered,
  };
}

/**
 * Hands a task to an agent: starts a T3 Code thread (when `canStartT3`, see canStartT3Thread), a Claude Code or
 * Copilot CLI session in a terminal (when the CLI is installed; an epic's orchestrates its tasks), one of the user's
 * custom hand-offs (CustomHandoffItems), or copies a ready-to-paste prompt for any harness.
 */
export function HandoffMenu({
  task,
  variant,
  canStartT3,
}: {
  task: TaskSummary;
  variant: Variant;
  canStartT3: boolean;
}) {
  const [near, setNear] = useState(false);
  const panel = variant === "panel";
  // What the cards read together has the Planned tasks only.
  const { offered } = useHandoffOffer(task, canStartT3, panel, panel || (near && task.status !== "planned"));
  useKeepLaunchOptionsWarm(task.id, offered, panel);
  const hoverPrefetch = usePrefetchLaunchOptionsOnHover(task.id, offered, setNear);
  return (
    <Menu>
      <Tooltip>
        <TooltipTrigger
          render={
            <MenuTrigger
              render={
                variant === "card" ? (
                  <button
                    type="button"
                    aria-label="Hand off to an agent"
                    className={chipClassName}
                    {...linkHandlers}
                    {...hoverPrefetch}
                  />
                ) : (
                  <Button variant="ghost" size="icon" aria-label="Hand off to an agent" {...hoverPrefetch} />
                )
              }
            />
          }
        >
          <TerminalIcon aria-hidden className={cn(variant === "card" && "size-3.5")} />
        </TooltipTrigger>
        <TooltipPopup>Hand off to an agent</TooltipPopup>
      </Tooltip>
      <MenuPopup align={variant === "card" ? "start" : "end"} {...cardHandlers}>
        <HandoffMenuItems task={task} canStartT3={canStartT3} />
      </MenuPopup>
    </Menu>
  );
}

/** The menu's items, which a card's right-click menu has too. Mounted while a menu is open. */
export function HandoffMenuItems({ task, canStartT3 }: { task: TaskSummary; canStartT3: boolean }) {
  const suggested = defaultHandoffMode(task);
  const [lastDepth] = useState(lastPlanDepth);
  const {
    modelSettings,
    runOn,
    anyPick,
    sessionOn,
    taskClis,
    machine,
    sessionClis,
    t3Menus,
    heldT3On,
    heldT3,
    offered,
  } = useHandoffOffer(task, canStartT3, false);
  const codeBranch = useFollowupCodeBranch(task);
  return (
    <>
      {offered.session ? <PrefetchSessionLaunchOptions taskId={task.id} /> : null}
      {heldT3On ? (
        <HeldT3Item task={task} on={heldT3On} />
      ) : canStartT3 ? (
        <>
          <PrefetchT3LaunchOptions taskId={task.id} />
          <MenuItem onClick={() => useDialogs.getState().openT3Launch(task.id)}>
            <T3Icon className="size-4.5 sm:size-4" />
            New T3 Code thread…
          </MenuItem>
        </>
      ) : t3Menus ? (
        <UnavailableItem icon={<T3Icon className="size-4.5 sm:size-4" />} label="New T3 Code thread…" />
      ) : null}
      {!sessionOn ? (
        <>
          <UnavailableItem icon={<SquareTerminalIcon />} label="New CLI session…" />
          <HandoffHint hint={cloudThreadHint(task, runOn.project, runOn.machines, anyPick)} />
        </>
      ) : null}
      <SessionLaunchItems
        clis={taskClis}
        machine={machine}
        label={(harness) => `New ${AGENT_HARNESSES[harness].label} session…`}
        onPick={(harness) => useDialogs.getState().openSessionLaunch(task.id, harness)}
      />
      <CustomHandoffItems
        task={task}
        starts={customHandoffStarts({ heldT3, clis: sessionClis })}
        popupProps={cardHandlers}
      />
      <MenuSeparator />
      {suggested === "orchestrate" ? (
        // An epic has one prompt: the one that starts its tasks.
        <MenuItem onClick={() => copyHandoffPrompt(task, "orchestrate", modelSettings)}>
          <ClipboardCopyIcon />
          Copy prompt to start its tasks
        </MenuItem>
      ) : suggested === "followup" ? (
        // A Done task's work is finished: a session on it asks about it, never plans or reopens it.
        <MenuItem onClick={() => copyHandoffPrompt(task, "followup", modelSettings, codeBranch)}>
          <ClipboardCopyIcon />
          Copy follow-up prompt
        </MenuItem>
      ) : (
        <>
          <MenuItem onClick={() => copyHandoffPrompt(task, "work", modelSettings)}>
            <ClipboardCopyIcon />
            Copy prompt
            {suggested === "work" ? (
              <span className="ms-auto ps-3 text-xs text-muted-foreground">Suggested</span>
            ) : null}
          </MenuItem>
          {PLAN_DEPTHS.map((depth) => (
            <MenuItem
              key={depth}
              title={PLAN_DEPTH_TEXT[depth].hint}
              onClick={() => {
                usePlanDepth.getState().remember(depth);
                copyHandoffPrompt(task, "plan", modelSettings, null, depth);
              }}
            >
              <LightbulbIcon />
              Copy {PLAN_DEPTH_TEXT[depth].label} prompt
              {suggested === "plan" && depth === lastDepth ? (
                <span className="ms-auto ps-3 text-xs text-muted-foreground">Suggested</span>
              ) : null}
            </MenuItem>
          ))}
        </>
      )}
    </>
  );
}

/**
 * "Ask an agent" on Settings → Automations: hands a prompt the board built (see automationPrompts.ts) to the user's own
 * agent, as a prompt to paste. There is no chat box: the agent already has the board's MCP tools, and what it makes lands as a draft to review.
 */
export function AskAgentMenu({
  label,
  prompt,
  variant = "ghost-muted",
  size = "xs",
  triggerLabel,
  caret = false,
  children,
}: {
  /** The trigger's accessible name when it shows no text. */
  label: string;
  /** Built when the menu is used, so a long definition isn't rendered for every row. */
  prompt: () => string;
  variant?: "ghost-muted" | "outline" | "default";
  size?: "xs" | "sm" | "icon-xs";
  /** The trigger's text; without it the trigger is the icon alone, named by `label`. */
  triggerLabel?: string;
  /** A ▾ after the text, where the trigger sits among plain buttons and should read as a menu. */
  caret?: boolean;
  children?: ReactNode;
}) {
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            variant={variant}
            size={triggerLabel ? size : "icon-xs"}
            aria-label={triggerLabel ? undefined : label}
            title={label}
          />
        }
      >
        {children ?? <SparklesIcon />}
        {triggerLabel}
        {caret && triggerLabel ? <ChevronDownIcon className="opacity-70" /> : null}
      </MenuTrigger>
      <MenuPopup align="end">
        <MenuItem onClick={() => copyPrompt(prompt(), "prompt")}>
          <ClipboardCopyIcon />
          Copy prompt
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

import {
  AGENT_HARNESSES,
  BRAND,
  defaultHandoffMode,
  suggestEpicsPrompt,
  taskHandoffPrompt,
  taskReferenceLine,
  type AppSettings,
  type HandoffMode,
  type Project,
  type TaskSummary,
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
import type { ReactNode } from "react";
import type { SyntheticEvent } from "react";
import { Button } from "~/components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "~/components/ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { HarnessIcon, T3Icon, useHandoffClis, useTaskHandoffClis } from "~/components/sessions/SessionParts";
import { copyPrompt } from "~/components/task/InlineInput";
import { useRunOn } from "~/components/task/RunOn";
import { sessionMachine } from "~/components/task/runOn.logic";
import { CustomHandoffItems } from "./CustomHandoffMenu";
import { cloudThreadHint, customHandoffStarts } from "./cloudRunner.logic";
import { canStartProjectT3Thread } from "./handoff.logic";
import { t3InMenus } from "./machineT3.logic";
import { useHeldT3Entry } from "./useHeldT3Entry";
import {
  PrefetchSessionLaunchOptions,
  PrefetchT3LaunchOptions,
  useKeepLaunchOptionsWarm,
  usePrefetchLaunchOptionsOnHover,
} from "./LaunchPrefetch";
import { offeredLaunchDialogs } from "./launchPrefetch.logic";
import { SessionLaunchItems } from "./SessionLaunchItems";
import { cn } from "~/lib/utils";
import { useBoard, useFollowupEpicBranch, useInCloud, useMachinePickPreview, useSettings } from "~/state/queries";
import { useReadOnly } from "~/state/connection";
import { useBoardPick, useDialogs, type PlanTarget } from "~/state/ui";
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
export function copyHandoffPrompt(
  task: Pick<TaskSummary, "id" | "number" | "title" | "suggestedModel"> &
    Partial<
      Pick<
        TaskSummary,
        "labels" | "kind" | "blocked" | "integrationBranch" | "delivery" | "parent" | "links" | "status"
      >
    >,
  mode: HandoffMode,
  modelSettings: Pick<AppSettings, "modelTiers" | "modelProfiles"> | undefined,
  /** For a follow-up: the epic's branch while the task's code is only there (see useFollowupEpicBranch in state/queries). */
  epicBranch: string | null = null,
) {
  const prompt = taskHandoffPrompt({
    task,
    boardUrl: boardUrl(),
    mode,
    epicBranch,
    mcpName: pastedMcpName(),
    ...(modelSettings ? { modelTiers: modelSettings.modelTiers, modelProfiles: modelSettings.modelProfiles } : {}),
  });
  copyPrompt(
    prompt,
    mode === "plan"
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
 * in a new T3 Code thread (when `canStartT3`, see canStartProjectT3Thread) or as a prompt to paste.
 */
export function SuggestEpicsMenu({ project, canStartT3 }: { project: Project; canStartT3: boolean }) {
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
        {canStartT3 ? <PrefetchT3LaunchOptions projectId={project.id} /> : null}
        {canStartT3 ? (
          <MenuItem onClick={() => useDialogs.getState().openProjectT3Launch(project.id)}>
            <T3Icon className="size-4.5 sm:size-4" />
            Suggest epics in a new T3 Code thread…
          </MenuItem>
        ) : null}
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
 * project's tasks, in a new T3 Code thread, a CLI session or a prompt to paste. Each opens the picker of the tasks
 * (PlanTasksDialog), with the cards Ctrl/⌘-clicked in this lane ticked; their count shows on the button.
 */
export function PlanTasksMenu({ project, canStartT3 }: { project: Project; canStartT3: boolean }) {
  const pickedIds = useBoardPick((s) => s.picked);
  const tasks = useBoard().data?.tasks;
  const picked = pickedIds.length ? pickedAmong(pickedIds, plannableTasks(tasks ?? [], project.id)).length : 0;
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
        <PlanTasksMenuItems project={project} canStartT3={canStartT3} />
      </MenuPopup>
    </Menu>
  );
}

/** The ways to start the planning session; shared by the lane button and the card menu's bulk Plan with an agent. */
export function PlanTasksMenuItems({ project, canStartT3 }: { project: Project; canStartT3: boolean }) {
  const sessionClis = useHandoffClis();
  const open = (target: PlanTarget) => useDialogs.getState().openPlanPicker(project.id, target);
  return (
    <>
      {canStartT3 ? (
        <MenuItem onClick={() => open({ kind: "t3" })}>
          <T3Icon className="size-4.5 sm:size-4" />
          Plan in a new T3 Code thread…
        </MenuItem>
      ) : null}
      {sessionClis.map((harness) => (
        <MenuItem key={harness} onClick={() => open({ kind: "session", harness })}>
          <HarnessIcon harness={harness} />
          Plan in a new {AGENT_HARNESSES[harness].label} session…
        </MenuItem>
      ))}
      {canStartT3 || sessionClis.length ? <MenuSeparator /> : null}
      <MenuItem onClick={() => open({ kind: "copy" })}>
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

/** An entry that can't be picked now, with why under it. */
function HintedItem({ icon, label, hint }: { icon: ReactNode; label: string; hint: string }) {
  return (
    <MenuItem disabled>
      {icon}
      <span className="flex min-w-0 flex-col">
        <span>{label}</span>
        <span className="max-w-72 text-xs whitespace-normal text-muted-foreground">{hint}.</span>
      </span>
    </MenuItem>
  );
}

/** Copies a short pointer to the task (see taskReferenceLine), for a new session on any task status. */
export function copyTaskReference(task: Pick<TaskSummary, "id" | "number" | "title">) {
  copyPrompt(taskReferenceLine({ task, boardUrl: boardUrl(), mcpName: pastedMcpName() }), `${BRAND.id} link`);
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
  const suggested = defaultHandoffMode(task);
  const modelSettings = useSettings().data;
  // A thread or session on a task a machine holds, or that a Backlog task is handed to at launch, starts on that machine:
  // its T3 Code and its CLIs (ADR 0020).
  const runOn = useRunOn(task);
  const inCloud = useInCloud();
  // On Any machine a session goes to the machine the board would pick now; the launch picks again (ADR 0039).
  const anyPick = useMachinePickPreview(task.id, inCloud && runOn.placement.state === "any").data;
  const sessionOn = sessionMachine(runOn.placement, anyPick);
  // In the cloud a session starts only on that machine, which starts it by itself in tmux there.
  const { clis: taskClis, machine } = useTaskHandoffClis({ hold: sessionOn, inCloud });
  // What custom hand-offs and the prefetch go by: the CLIs a session can start in.
  const sessionClis = taskClis.filter((cli) => !cli.unavailable).map((cli) => cli.harness);
  // A held task's thread starts in its machine's T3 Code, whatever the board's own (HeldT3Item).
  const t3Menus = t3InMenus(modelSettings, inCloud);
  const heldT3On = sessionOn && t3Menus ? sessionOn : null;
  // The panel asks the machine whether its T3 Code can start the thread; a card only reads an answer already cached
  // (its open menu asks, through HeldT3Item).
  const heldT3 = useHeldT3Entry({ hold: heldT3On, projectId: task.projectId }, variant === "panel");
  // The dialogs this menu offers, which are the ones loaded ahead of a click.
  const offered = offeredLaunchDialogs({ canStartT3, heldT3: heldT3On ? heldT3 : null, sessionClis });
  useKeepLaunchOptionsWarm(task.id, offered, variant === "panel");
  const hoverPrefetch = usePrefetchLaunchOptionsOnHover(task.id, offered);
  const epicBranch = useFollowupEpicBranch(task);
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
                    {...cardHandlers}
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
        ) : inCloud && t3Menus ? (
          <HintedItem
            icon={<T3Icon className="size-4.5 self-start sm:size-4" />}
            label="New T3 Code thread…"
            hint={cloudThreadHint(task, runOn.project, runOn.machines, anyPick)}
          />
        ) : null}
        {inCloud && !sessionOn ? (
          <HintedItem
            icon={<SquareTerminalIcon className="self-start" />}
            label="New CLI session…"
            hint={cloudThreadHint(task, runOn.project, runOn.machines, anyPick)}
          />
        ) : null}
        <SessionLaunchItems
          clis={taskClis}
          machine={machine}
          label={(harness) => `New ${AGENT_HARNESSES[harness].label} session…`}
          onPick={(harness) => useDialogs.getState().openSessionLaunch(task.id, harness)}
        />
        <CustomHandoffItems
          task={task}
          starts={customHandoffStarts({ inCloud, canStartT3, heldT3, clis: sessionClis })}
          popupProps={cardHandlers}
        />
        {canStartT3 || heldT3On || taskClis.length || inCloud ? <MenuSeparator /> : null}
        {suggested === "orchestrate" ? (
          // An epic has one prompt: the one that starts its tasks.
          <MenuItem onClick={() => copyHandoffPrompt(task, "orchestrate", modelSettings)}>
            <ClipboardCopyIcon />
            Copy prompt to start its tasks
          </MenuItem>
        ) : suggested === "followup" ? (
          // A Done task's work is finished: a session on it asks about it, never plans or reopens it.
          <MenuItem onClick={() => copyHandoffPrompt(task, "followup", modelSettings, epicBranch)}>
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
            <MenuItem onClick={() => copyHandoffPrompt(task, "plan", modelSettings)}>
              <LightbulbIcon />
              Copy planning prompt
              {suggested === "plan" ? (
                <span className="ms-auto ps-3 text-xs text-muted-foreground">Suggested</span>
              ) : null}
            </MenuItem>
          </>
        )}
      </MenuPopup>
    </Menu>
  );
}

/**
 * "Ask an agent" on Settings → Sail: hands a prompt the board built (see automationPrompts.ts) to the user's own
 * agent, as a new T3 Code thread in a project (one item per project that can start one) or a prompt to paste. There is
 * no chat box: the agent already has the board's MCP tools, and what it makes lands as a draft to review.
 */
export function AskAgentMenu({
  label,
  prompt,
  threadLabel,
  projectId,
  writesCode = false,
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
  /** Names the new thread's dialog ("Ask an agent to change Review PRs"). */
  threadLabel: string;
  /** Offer only this project's thread (a failed run's), when it is known and can start one. */
  projectId?: string | null;
  /** The prompt may change the repo (fixing a run), so its thread starts where T3 would by default. */
  writesCode?: boolean;
  variant?: "ghost-muted" | "outline" | "default";
  size?: "xs" | "sm" | "icon-xs";
  /** The trigger's text; without it the trigger is the icon alone, named by `label`. */
  triggerLabel?: string;
  /** A ▾ after the text, where the trigger sits among plain buttons and should read as a menu. */
  caret?: boolean;
  children?: ReactNode;
}) {
  const readOnly = useReadOnly();
  const board = useBoard().data;
  const settings = useSettings().data;
  const t3 = board?.integrations.t3;
  const startable = (board?.projects ?? []).filter(
    (p) => p.archivedAt === null && t3 && canStartProjectT3Thread(p, t3, settings),
  );
  const projects = startable.some((p) => p.id === projectId) ? startable.filter((p) => p.id === projectId) : startable;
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
        {projects.map((project) => (
          <MenuItem
            key={project.id}
            disabled={readOnly}
            onClick={() => useDialogs.getState().openPromptT3Launch(project.id, threadLabel, prompt(), writesCode)}
          >
            <T3Icon className="size-4.5 sm:size-4" />
            {projects.length > 1 ? `New T3 Code thread in ${project.title}…` : "New T3 Code thread…"}
          </MenuItem>
        ))}
        {projects.length > 0 ? <MenuSeparator /> : null}
        <MenuItem onClick={() => copyPrompt(prompt(), "prompt")}>
          <ClipboardCopyIcon />
          Copy prompt
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

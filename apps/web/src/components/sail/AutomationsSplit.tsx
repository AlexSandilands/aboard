// Settings → Automations: every automation in one list down the left, grouped, each with its switch, and
// the picked one's detail on the right (the Providers page's split card). Built-ins switched off stay in the list,
// dimmed; custom automations are listed once, under Yours.
import {
  SAIL_FIX_PRS,
  SAIL_MERGE_EPIC_PRS,
  SAIL_IMPROVE,
  SAIL_ORCHESTRATE,
  SAIL_RECURRING,
  SAIL_REVIEW_PRS,
  SAIL_START_PLANNED,
  automationSentence,
  awaitsFirstYes,
  createAutomationPrompt,
  customAutomationId,
  isBoardOperation,
  isOnMode,
  boardState,
  splitFieldsByTier,
  whereEverywhere,
  whereOffEverywhere,
  whereOwnOn,
  type BoardOperationId,
  type SailAgentDefaults,
  type SailAutomation,
  type SailMode,
  type SailField,
  type SailScopeEntry,
  type CustomAutomation,
} from "@repo/contracts";
import { boardUrl } from "~/lib/boardAddress";
import { pastedMcpName } from "~/lib/serverRole";
import { useNavigate, useSearch } from "@tanstack/react-router";
import {
  ArchiveIcon,
  BotIcon,
  ChevronRightIcon,
  EyeIcon,
  GitMergeIcon,
  type LucideIcon,
  PlayIcon,
  PlusIcon,
  RepeatIcon,
  ScanSearchIcon,
  SparklesIcon,
  SquareTerminalIcon,
  Undo2Icon,
  WorkflowIcon,
  WrenchIcon,
} from "lucide-react";
import { useState } from "react";
import { SettingsLink, SettingsNote, SettingsRow, StatusDot } from "~/components/settings/shell/settingsLayout";
import {
  DetailBody,
  DetailHeader,
  DetailSection,
  SplitBack,
  SplitCard,
  SplitList,
  SplitListAction,
  SplitListGroup,
  SplitListItem,
} from "~/components/settings/agents/SplitCard";
import { FROM_SETTINGS_LIST } from "~/components/settings/shell/settingsNavigation";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { AskAgentMenu } from "~/components/handoff/HandoffActions";
import { ConfirmDialog } from "~/components/task/ConfirmDialog";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "~/components/ui/collapsible";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Switch } from "~/components/ui/switch";
import { cn } from "~/lib/utils";
import { inheritDetail } from "~/components/models/choicePicker.logic";
import { OpModelRow } from "~/components/settings/OpModelRow";
import { useSeveralBoards } from "~/state/boards";
import { useDeleteCustomAutomation } from "~/state/customAutomations";
import { useReadOnly } from "~/state/connection";
import { useBoardClock, useCantManage, useSailOverview, useSailProjectScopes, useBoard } from "~/state/queries";
import { useSettings } from "~/state/queries";
import { useSetImprove, useSetSailScope } from "~/state/mutations";
import { AutomationField, type AutomationItem, type ConfigUpdate } from "./AutomationRows";
import { ExportAutomationButton } from "./ExportAutomationButton";
import {
  advancedChangedCount,
  advancedFieldNames,
  fieldChanged,
  fieldDefault,
  agentFieldsTitle,
  agentSummary,
  groupAutomations,
  isOffEverywhere,
  liveElsewhereText,
  onInProjectsText,
  rowSubline,
  selectedAutomation,
  splitAgentFields,
  statusLine,
  staysOnText,
  switchState,
  type AutomationReach,
  type RowSubline,
  type LastRun,
} from "./automationList.logic";
import {
  BOARD_MODES,
  boardModeToSave,
  boardSwitchValue,
  modeDescription,
  previewHint,
  restoreMode,
  withConfigValue,
} from "./sail.logic";
import { AddAutomationDialog } from "./AddAutomationDialog";
import { AskToChange } from "./AskAgentButtons";
import type { QuickSetupState } from "./QuickSetup";
import { BlockedWarning, OffBecauseNotice } from "./InputsAndSlots";
import { HintNotice, PausedRows, WeekSection } from "./HealthSections";
import { hintsFor, pausedText, pausesFor } from "./health.logic";
import { MergeTargets } from "./MergeTargets";
import { ModeSwitch } from "./ModeSwitch";
import { RecurringRulesByProject } from "~/components/recurring/RecurringSection";
import { RunHistoryLink } from "./RunHistoryLink";
import { useWhere } from "./useWhere";
import { ownSettingsLabel } from "./where.logic";
import { PlacesSection } from "./PlacesSection";
import { RequestNotice } from "./RequestNotice";
import { WhereItRuns } from "./WhereItRuns";

const BUILTIN_ICONS: Record<string, LucideIcon> = {
  [SAIL_START_PLANNED]: PlayIcon,
  [SAIL_ORCHESTRATE]: WorkflowIcon,
  [SAIL_IMPROVE]: SparklesIcon,
  [SAIL_REVIEW_PRS]: ScanSearchIcon,
  [SAIL_FIX_PRS]: WrenchIcon,
  [SAIL_MERGE_EPIC_PRS]: GitMergeIcon,
  [SAIL_RECURRING]: RepeatIcon,
  auto_archive: ArchiveIcon,
};

function AutomationIcon({ automation, className }: { automation: SailAutomation; className?: string }) {
  const Icon = BUILTIN_ICONS[automation.key] ?? (automation.needsAgent ? BotIcon : SquareTerminalIcon);
  return <Icon aria-hidden className={cn("size-4 shrink-0 text-muted-foreground", className)} />;
}

/** One automation with what the list and detail show of it. */
export interface ListedAutomation extends AutomationItem {
  reach: AutomationReach;
  lastRun: LastRun | undefined;
  /** Its "would …" runs over the last 7 days. */
  previewRuns: number;
  custom: CustomAutomation | null;
}

/**
 * The mode for all projects, from a list row's switch, the detail header's Switch on/off and its Mode row. Turning it
 * on from off is Everywhere, so the project rows Only in… left are dropped with it and a later off really is off; any
 * other choice is the row for all projects (Off saves Inherit, as before).
 *
 * Switching off (`switchOff`) asks first when projects or epics set their own On, since switching off only the rest
 * leaves them running: Off everywhere clears them, Keep theirs on keeps them. It asks too when another board's projects
 * do, which nothing here clears, so that nobody takes it for stopped. `dialog` is that question, to render.
 */
function useBoardMode(item: ListedAutomation): {
  set: (mode: SailMode) => void;
  ready: boolean;
  /** How many projects and epics set their own On or Preview; 0 while loading. */
  ownOn: number;
  offEverywhere: () => void;
  switchOff: () => void;
  dialog: React.ReactNode;
} {
  const { input, apply } = useWhere(item.automation);
  const [asking, setAsking] = useState(false);
  const own = input ? whereOwnOn(input) : null;
  const ownOn = own ? own.projects.length + own.epics.length : 0;
  const set = (mode: SailMode) => {
    if ((mode === "on" || mode === "preview") && input && boardState(input.board) === "off") {
      const writes = whereEverywhere(input, mode);
      if (writes.length > 0) apply.mutate(writes);
    } else item.onMode(boardModeToSave(mode));
  };
  const offEverywhere = () => {
    if (!input) return;
    const writes = whereOffEverywhere(input);
    if (writes.length > 0) apply.mutate(writes);
  };
  const boardOn = input ? boardState(input.board) !== "off" : false;
  return {
    // Turning on from off needs the project and epic rows to drop, so it waits for them rather than saving only the board.
    ready: input !== null,
    set,
    ownOn,
    offEverywhere,
    // Until the scopes load it can't tell whether projects set their own On, so it doesn't guess (the controls wait too).
    switchOff: () => {
      if (!input) return;
      if (ownOn > 0 || item.reach.elsewhere.length > 0) setAsking(true);
      else set("off");
    },
    dialog: (
      <SwitchOffDialog
        open={asking}
        onOpenChange={setAsking}
        title={item.automation.title}
        projects={own?.projects.map((p) => p.title) ?? []}
        epics={own?.epics.length ?? 0}
        elsewhere={item.reach.elsewhere}
        boardOn={boardOn}
        onEverywhere={offEverywhere}
        onRestOnly={() => set("off")}
      />
    ),
  };
}

/**
 * Asked when switching off an automation that projects or epics set On themselves: Off everywhere clears their own
 * On; Keep theirs on switches off the rest and leaves them running. With the rest off already, only Off everywhere is
 * offered. What other boards' projects set On themselves stays on, which it
 * says; with nothing here to clear, that is all it says.
 */
function SwitchOffDialog({
  open,
  onOpenChange,
  title,
  projects,
  epics,
  elsewhere,
  boardOn,
  onEverywhere,
  onRestOnly,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  projects: string[];
  epics: number;
  elsewhere: AutomationReach["elsewhere"];
  boardOn: boolean;
  onEverywhere: () => void;
  onRestOnly: () => void;
}) {
  const where = [
    ...(projects.length > 0 ? [projects.length <= 3 ? projects.join(", ") : `${projects.length} projects`] : []),
    ...(epics > 0 ? [epics === 1 ? "1 epic" : `${epics} epics`] : []),
  ].join(" and ");
  const staysOn = staysOnText(elsewhere);
  const everywhere = staysOn ? "Off everywhere else" : "Off everywhere";
  const done = (fn: () => void) => () => {
    fn();
    onOpenChange(false);
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup showCloseButton={false} className="max-w-md">
        <DialogHeader>
          <DialogTitle>Switch off {title}?</DialogTitle>
          <DialogDescription>
            {staysOn}{" "}
            {where ? (
              <>
                {where} {projects.length + epics === 1 ? "sets its" : "set their"} own On, which beats the mode for all
                projects.{" "}
                {boardOn
                  ? `${everywhere} clears that too; Keep theirs on switches off only the rest.`
                  : `${everywhere} clears that${staysOn ? "." : ", so it runs nowhere."}`}
              </>
            ) : null}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogClose render={<Button variant="ghost" />}>Cancel</DialogClose>
          {boardOn && where ? (
            <Button variant="outline" onClick={done(onRestOnly)}>
              Keep theirs on
            </Button>
          ) : null}
          <Button variant="destructive" onClick={done(where ? onEverywhere : onRestOnly)}>
            {where ? everywhere : "Switch off"}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/** A custom automation whose agent action starts from a check script, which still runs for real in Preview. */
export const hasCheckScript = (custom: CustomAutomation | null): boolean =>
  custom?.action.kind === "agent" && custom.action.check !== null;

/** The list and the picked automation's detail. The automation in `?automation=` is picked; with none, the first. */
export function AutomationsSplit({
  items,
  pending,
  rejected,
  quickSetup,
}: {
  items: ListedAutomation[];
  /** What Quick setup in the Add dialog reads. */
  quickSetup: QuickSetupState;
  pending: boolean;
  rejected: number;
}) {
  const navigate = useNavigate();
  const requested = useSearch({ strict: false, select: (search) => search.automation });
  const [adding, setAdding] = useState(false);
  const autoPaused = useSailOverview().data?.autoPaused ?? [];
  const groups = groupAutomations(items);
  const ordered = groups.flatMap((g) => g.items);
  const selectedKey = selectedAutomation(
    ordered.map((i) => i.automation.key),
    requested,
  );
  const selected = ordered.find((i) => i.automation.key === selectedKey) ?? null;
  const select = (automation: string | undefined) =>
    void navigate({
      to: "/settings/$page",
      params: { page: "automations" },
      search: automation ? { automation } : {},
      replace: true,
    });

  return (
    <>
      <SplitCard
        detailOpen={requested !== undefined && selected !== null}
        list={
          <SplitList label="Automations">
            {groups.map((group) => (
              <SplitListGroup key={group.group} label={group.label}>
                {group.items.map((item) => (
                  <ListRow
                    key={item.automation.key}
                    item={item}
                    paused={pausedText(pausesFor(autoPaused, item.automation.key))}
                    pending={pending}
                    selected={item.automation.key === selectedKey}
                    onSelect={() => select(item.automation.key)}
                  />
                ))}
              </SplitListGroup>
            ))}
            <div className="flex items-center gap-1 pe-2 sm:pe-3">
              <div className="min-w-0 flex-1">
                <EditingControls needsManage>
                  <SplitListAction
                    icon={<PlusIcon className="size-4 shrink-0" />}
                    label="Add automation"
                    onClick={() => setAdding(true)}
                  />
                </EditingControls>
              </div>
              <AskAgentMenu
                label="Ask an agent to write an automation"
                prompt={() => createAutomationPrompt({ boardUrl: boardUrl(), mcpName: pastedMcpName() })}
              />
            </div>
          </SplitList>
        }
      >
        {selected ? (
          <AutomationDetail
            key={selected.automation.key}
            item={selected}
            pending={pending}
            rejected={rejected}
            onBack={() => select(undefined)}
          />
        ) : (
          <SettingsNote>No automations are installed yet.</SettingsNote>
        )}
      </SplitCard>
      <AddAutomationDialog open={adding} onOpenChange={setAdding} quickSetup={quickSetup} />
    </>
  );
}

function ListRow({
  item,
  paused,
  pending,
  selected,
  onSelect,
}: {
  item: ListedAutomation;
  /** "Paused in storefront" when it paused itself somewhere after failing. */
  paused: string | null;
  pending: boolean;
  selected: boolean;
  onSelect: () => void;
}) {
  const { automation, entry, reach, lastRun } = item;
  const board = useBoardMode(item);
  const on = isOnMode(entry.mode);
  const off = !automation.alwaysOn && isOffEverywhere(reach);
  const state = switchState(reach);
  return (
    <>
      <SplitListItem
        id={`sail.automations.${automation.key}`}
        icon={<AutomationIcon automation={automation} />}
        title={automation.title}
        subtitle={
          <Subline
            line={rowSubline(reach, lastRun, {
              paused: off ? null : paused,
              preview: entry.mode === "preview",
              switchless: automation.alwaysOn,
            })}
          />
        }
        dimmed={off}
        selected={selected}
        onSelect={onSelect}
        // Recurring tasks has no switch: each of its rules has its own, in the detail.
        trailing={
          automation.alwaysOn ? null : (
            <EditingControls needsManage>
              <Switch
                size="sm"
                aria-label={
                  state === "mixed"
                    ? `${automation.title}: ${onInProjectsText(reach)}, off for the rest`
                    : `${automation.title} in all projects`
                }
                checked={on}
                mixed={state === "mixed"}
                // On somewhere, so the track takes a tint of On rather than the plain Off of a mixed selection.
                className="data-[mixed]:bg-primary/45"
                // Either way it waits for the scopes: switching on drops Only in…'s rows, switching off asks about them.
                disabled={pending || !board.ready || (!on && state !== "mixed" && Boolean(automation.blocked))}
                title={!on && state !== "mixed" && automation.blocked ? automation.blocked : undefined}
                // Back on in the mode it was last on in, or Preview for one that has never run. A mixed switch is on
                // somewhere, so a click switches it off.
                onCheckedChange={(next) =>
                  next && state !== "mixed" ? board.set(restoreMode(entry, lastRun !== undefined)) : board.switchOff()
                }
              />
            </EditingControls>
          )
        }
      />
      {board.dialog}
    </>
  );
}

/** A row's subline: the state its switch can't show as a coloured word, then where it runs and its last run. */
function Subline({ line }: { line: RowSubline }) {
  return (
    <>
      {line.word ? (
        <span
          className={cn(
            "font-medium",
            line.word.tone === "danger" ? "text-destructive-foreground" : "text-warning-foreground",
          )}
        >
          {line.word.text}
        </span>
      ) : null}
      {line.word && line.text ? line.sep : null}
      {line.text}
    </>
  );
}

/**
 * The picked automation: its state and actions, the sentence saying what it does, where it runs, its essential
 * settings, then a closed Advanced section for the rest (with a dot when anything there isn't the default).
 */
function AutomationDetail({
  item,
  pending,
  rejected,
  onBack,
}: {
  item: ListedAutomation;
  pending: boolean;
  rejected: number;
  onBack: () => void;
}) {
  const { automation, entry, reach, custom, lastRun, previewRuns, onConfig } = item;
  const board = useBoardMode(item);
  const clock = useBoardClock();
  const cantManage = useCantManage();
  const readOnly = useReadOnly() || cantManage;
  const navigate = useNavigate();
  // A field drawn in another's row (`inRowOf`), or set in the Where it runs table, gets no row of its own.
  const { essential, advanced } = splitFieldsByTier(automation.fields.filter((f) => !f.inRowOf && !f.inWhereTable));
  const overview = useSailOverview().data;
  const agentDefaults = overview?.engine.agentDefaults ?? {};
  const hints = hintsFor(overview?.hints ?? [], automation.key);
  const pauses = pausesFor(overview?.autoPaused ?? [], automation.key);
  const agent = splitAgentFields(advanced);
  // A built-in's model is among its settings, not folded away; one of the user's own sets it under Advanced.
  const modelOp = !custom && agent.model?.kind === "model" ? agent.model.operation : undefined;
  const modelHere =
    agent.model?.kind === "model" && modelOp && isBoardOperation(modelOp)
      ? { automation, field: agent.model, op: modelOp, entry, rejected, onConfig, agentDefaults }
      : null;
  const folded = modelHere ? advanced.filter((f) => f !== modelHere.field) : advanced;
  const on = isOnMode(entry.mode);
  const preview = entry.mode === "preview";
  const switchless = automation.alwaysOn;
  const off = !switchless && isOffEverywhere(reach);
  const mixed = !switchless && switchState(reach) === "mixed";
  // Off for all projects, and on in some by their own switch, this board's or another's.
  const inSome = !switchless && !off && !reach.board;
  const liveElsewhere = liveElsewhereText(reach);
  const severalBoards = useSeveralBoards();
  const checkScript = hasCheckScript(custom);
  // Its notice says why it is off.
  const waiting = custom ? awaitsFirstYes(custom) : false;
  const editCustom = (id: string) =>
    void navigate({
      to: "/settings/automations/custom/$customId",
      params: { customId: id },
      state: FROM_SETTINGS_LIST,
    });
  const field = (f: (typeof automation.fields)[number]) => (
    <AutomationField
      key={f.key}
      automation={automation}
      field={f}
      entry={entry}
      projectId={null}
      rejected={rejected}
      onConfig={onConfig}
    />
  );

  return (
    <DetailBody>
      <SplitBack label="All automations" onBack={onBack} />
      <DetailHeader
        icon={<AutomationIcon automation={automation} className="size-6" />}
        title={automation.title}
        subtitle={
          <span className="flex items-center gap-1.5">
            {switchless ? null : (
              <StatusDot
                tone={off ? "muted" : preview && !inSome ? "warning" : "success"}
                label={off ? "Off" : inSome ? "On in some projects" : preview ? "Preview" : "On"}
              />
            )}
            <span className="truncate">{switchless ? "Each rule has its own switch" : statusLine(reach, preview)}</span>
            {custom ? (
              <Badge variant="outline" size="sm">
                Custom
              </Badge>
            ) : null}
          </span>
        }
        actions={
          <>
            {switchless ? null : (
              <EditingControls needsManage>
                <Button
                  size="xs"
                  variant="ghost-muted"
                  disabled={pending || !board.ready || (!on && !mixed && Boolean(automation.blocked))}
                  // A mixed automation runs somewhere, so this switches it off, as its list switch does.
                  onClick={() =>
                    on || mixed ? board.switchOff() : board.set(restoreMode(entry, lastRun !== undefined))
                  }
                >
                  {on || mixed ? "Switch off" : "Switch on"}
                </Button>
              </EditingControls>
            )}
            <AskToChange
              automation={automation}
              custom={custom}
              sentence={automationSentence(automation, entry.effectiveConfig, { custom, zone: clock.named })}
            />
            {custom ? <CustomActions custom={custom} /> : null}
          </>
        }
      />
      {custom?.proposal || custom?.approval ? (
        <div className="px-3 sm:px-4">
          <RequestNotice custom={custom} />
        </div>
      ) : null}
      {(automation.blocked && !waiting) || custom?.offBecause ? (
        <div className="space-y-2 px-3 sm:px-4">
          {automation.blocked && !waiting && !custom?.offUntilEdited ? (
            <BlockedWarning reason={automation.blocked} />
          ) : null}
          {custom?.offBecause ? <OffBecauseNotice reason={custom.offBecause} /> : null}
        </div>
      ) : null}
      {hints.length > 0 ? (
        <div className="space-y-2 px-3 sm:px-4">
          {hints.map((hint) => (
            <HintNotice key={hint.id} hint={hint} target={{ onConfig }} />
          ))}
        </div>
      ) : null}
      {preview ? (
        <PreviewNotice
          count={previewRuns}
          automation={automation.key}
          disabled={pending || Boolean(automation.blocked)}
          onTurnOn={() => board.set("on")}
        />
      ) : null}
      <DetailSection title="What it does">
        <div className="flex flex-col gap-3 px-3 py-3 @min-[32rem]/split:flex-row @min-[32rem]/split:items-start sm:px-4">
          <p className="min-w-0 flex-1 text-sm leading-relaxed text-foreground">
            {automationSentence(automation, entry.effectiveConfig, { custom, zone: clock.named })}
          </p>
          {/* While it's on, This week links to its runs. */}
          {off ? (
            <div className="shrink-0 self-start">
              <RunHistoryLink automation={automation.key} label="All runs" size="xs" />
            </div>
          ) : null}
        </div>
        {switchless ? null : (
          <SettingsRow
            id={`sail.automations.${automation.key}.board`}
            title={
              <>
                Mode <span className="text-muted-foreground">· for all projects</span>
              </>
            }
            description={
              !on && inSome ? (
                <>
                  <span className="font-medium text-foreground">Off, except where a project sets its own.</span>{" "}
                  {onInProjectsText(reach)}.{" "}
                  {mixed ? (
                    <button
                      type="button"
                      className="cursor-pointer text-foreground underline underline-offset-2 hover:text-primary disabled:cursor-not-allowed disabled:opacity-64"
                      disabled={pending || !board.ready || readOnly}
                      onClick={board.offEverywhere}
                    >
                      {reach.elsewhere.length > 0 ? "Turn off on this board" : "Turn off everywhere"}
                    </button>
                  ) : null}
                </>
              ) : (
                [
                  modeDescription(boardSwitchValue(entry.mode) as "off" | "preview" | "on", automation, checkScript),
                  preview && liveElsewhere ? `${liveElsewhere}, which set their own.` : null,
                  severalBoards ? "This is for the projects of every board." : null,
                ]
                  .filter(Boolean)
                  .join(" ")
              )
            }
            infoLabel="More about Mode"
            info="A project or epic that sets its own mode beats this one. Off: nothing runs. Preview: each time it would act, a run marked Preview is recorded instead; no agent starts and nothing on the board or on GitHub changes. A custom automation's check script is the exception: it runs for real. New, imported and drafted automations save in Preview."
            control={
              <EditingControls needsManage>
                <ModeSwitch
                  label={`${automation.title} in all projects`}
                  modes={BOARD_MODES}
                  value={boardSwitchValue(entry.mode)}
                  disabled={pending || (!on && !board.ready)}
                  blocked={automation.blocked}
                  onChange={board.set}
                />
              </EditingControls>
            }
          />
        )}
      </DetailSection>
      <EditingControls needsManage className="space-y-5">
        {switchless ? <RecurringRulesByProject /> : null}
        {switchless ? null : (
          <WhereItRuns automation={automation} everywhereMode={restoreMode(entry, lastRun !== undefined)} />
        )}
        <PlacesSection automation={automation} custom={custom ?? undefined} />
      </EditingControls>
      {automation.key === SAIL_ORCHESTRATE ? (
        <p className="px-3 text-xs text-muted-foreground sm:px-4">
          Each lane&apos;s pill also shows Orchestrate&apos;s next check and has Run now.
        </p>
      ) : null}
      {pauses.length > 0 ? (
        <DetailSection title="Paused">
          <PausedRows pauses={pauses} />
        </DetailSection>
      ) : null}
      {off ? null : <WeekSection automation={automation.key} />}
      <EditingControls needsManage className="space-y-5">
        {automation.key === SAIL_MERGE_EPIC_PRS ? (
          <MergeTargets automation={automation} entry={entry} rejected={rejected} onConfig={onConfig} />
        ) : essential.length > 0 || modelHere ? (
          <DetailSection title="Settings">
            {modelHere ? <OwnModelRow {...modelHere} /> : null}
            {essential.map(field)}
          </DetailSection>
        ) : null}
        {automation.improve === null ? null : <ImproveSection automation={automation} improve={automation.improve} />}
      </EditingControls>
      {switchless ? null : <ProjectsOwnSettings automation={automation} />}
      {custom ? (
        <DetailSection title="Trigger and action">
          <SettingsRow
            title="Edit the automation"
            description="Its trigger, filters, prompt or command, inputs and tool slots."
            control={
              <Button size="xs" variant="outline" onClick={() => editCustom(custom.id)}>
                Edit
              </Button>
            }
          />
        </DetailSection>
      ) : null}
      {folded.length > 0 ? (
        <AdvancedSection
          changed={advancedChangedCount({ ...automation, fields: folded }, entry.config, agentDefaults)}
          fields={advancedFieldNames(folded)}
        >
          {custom && agent.model?.kind === "model" ? (
            <ModelLine
              automation={automation}
              field={agent.model}
              entry={entry}
              rejected={rejected}
              onConfig={onConfig}
              agentDefaults={agentDefaults}
            />
          ) : null}
          {agent.runner.length > 0 ? (
            <AgentDefaultsLine
              automation={automation}
              fields={agent.runner}
              entry={entry}
              rejected={rejected}
              onConfig={onConfig}
              agentDefaults={agentDefaults}
            />
          ) : null}
          {agent.rest.map((f) => (
            <AutomationField
              key={f.key}
              automation={automation}
              field={f}
              entry={entry}
              projectId={null}
              rejected={rejected}
              onConfig={onConfig}
              defaults={{ value: fieldDefault(automation, f, agentDefaults) }}
            />
          ))}
        </AdvancedSection>
      ) : null}
      {off && !custom ? (
        <p className="px-3 text-xs text-muted-foreground sm:px-4">
          {automation.title} is off everywhere. Its settings are kept for when you switch it on.
        </p>
      ) : null}
      {board.dialog}
    </DetailBody>
  );
}

/**
 * Improve automations' opt-in (docs/features/suggestions.md#the-improve-automation): each machine that ran this
 * automation reviews its own runs of it and suggests changes, which wait for the user in Settings › Skills › Suggestions.
 */
function ImproveSection({ automation, improve }: { automation: SailAutomation; improve: boolean }) {
  const setImprove = useSetImprove();
  return (
    <DetailSection title="Improvements">
      <SettingsRow
        id={`sail.automations.${automation.key}.improve`}
        title="Let machines suggest improvements"
        description="Each week Improve automations, where it is on, has every machine that ran this automation review its own runs of it and suggest changes to its prompt and skills. Nothing changes until you accept one in Settings › Skills › Suggestions."
        control={
          <Switch
            aria-label={`Let machines suggest improvements to ${automation.title}`}
            checked={improve}
            disabled={setImprove.isPending}
            onCheckedChange={(checked) => setImprove.mutate({ automation: automation.key, improve: checked })}
          />
        }
      />
    </DetailSection>
  );
}

type FieldLineProps<F> = {
  automation: SailAutomation;
  entry: SailScopeEntry;
  rejected: number;
  onConfig: ConfigUpdate;
  /** The agent defaults of Agent controls, what the agent's fields are when not set here. */
  agentDefaults: Partial<SailAgentDefaults>;
} & F;

/**
 * The model a built-in automation's runs start on. A pick saved on the automation itself, from when its model was under
 * Advanced, beats this one, so it shows in its place until it is reset.
 */
function OwnModelRow({
  op,
  ...line
}: FieldLineProps<{ field: Extract<SailField, { kind: "model" }>; op: BoardOperationId }>) {
  const { automation, field, entry, agentDefaults, rejected, onConfig } = line;
  if (!fieldChanged(automation, field, entry.config, agentDefaults)) return <OpModelRow op={op} title="Model" />;
  return (
    <AutomationField
      automation={automation}
      field={field}
      entry={entry}
      projectId={null}
      rejected={rejected}
      onConfig={onConfig}
      defaults={{ value: fieldDefault(automation, field, agentDefaults) }}
    />
  );
}

/**
 * The agent's model of one of the user's automations as one line: what it is unless set here, what that resolves to, and
 * Override. Overriding, or once set here, it is the model picker with a ↶ the whole time, its way back out.
 */
function ModelLine({
  automation,
  field,
  entry,
  rejected,
  onConfig,
  agentDefaults,
}: FieldLineProps<{ field: Extract<SailField, { kind: "model" }> }>) {
  const settings = useSettings().data;
  const [overriding, setOverriding] = useState(false);
  const op = field.operation ?? "customTask";
  const changed = fieldChanged(automation, field, entry.config, agentDefaults);
  if (overriding || changed || !settings) {
    return (
      <AutomationField
        automation={automation}
        field={field}
        entry={entry}
        projectId={null}
        rejected={rejected}
        onConfig={onConfig}
        defaults={{ value: fieldDefault(automation, field, agentDefaults) }}
        alwaysReset
        onReset={() => setOverriding(false)}
      />
    );
  }
  return (
    <SettingsRow
      id={`sail.automations.${automation.key}.model`}
      title="Model"
      description={
        op === "customDetached" ? "The Light tier, unless set here." : "The task's own model, unless set here."
      }
      status={`Now: ${inheritDetail(op, { needs: field.needs }, settings)}`}
      control={
        <Button size="xs" variant="outline" onClick={() => setOverriding(true)}>
          Override
        </Button>
      }
    />
  );
}

/**
 * Runner, timeout and T3 access as one line: the defaults from Agent controls, or how many are set
 * here, with what they come to now. Override opens a row per field; a field's ↶ shows only while it differs from its
 * default and resets that field alone, and the line's ↶ Reset puts them all back and closes it.
 */
function AgentDefaultsLine({
  automation,
  fields,
  entry,
  rejected,
  onConfig,
  agentDefaults,
}: FieldLineProps<{ fields: SailField[] }>) {
  const [overriding, setOverriding] = useState(false);
  const changed = fields.filter((f) => fieldChanged(automation, f, entry.config, agentDefaults));
  const open = overriding || changed.length > 0;
  const summary = agentSummary(fields, entry.effectiveConfig);
  const limits = <SettingsLink to="sail.limits.agent-defaults">Agent controls</SettingsLink>;
  const resetAll = () => {
    onConfig((current) => fields.reduce((config, f) => withConfigValue(config, f.key, undefined), current));
    setOverriding(false);
  };
  return (
    <>
      <SettingsRow
        id={`sail.automations.${automation.key}.agent`}
        title={agentFieldsTitle(fields)}
        description={
          changed.length > 0 ? (
            <>
              {changed.length} set here, the rest from {limits}.
            </>
          ) : (
            <>The defaults from {limits}.</>
          )
        }
        status={summary ? `Now: ${summary}` : undefined}
        control={
          open ? (
            <Button
              size="xs"
              variant="outline"
              title={`Put all ${fields.length} back to Agent controls`}
              onClick={resetAll}
            >
              <Undo2Icon />
              Reset
            </Button>
          ) : (
            <Button size="xs" variant="outline" onClick={() => setOverriding(true)}>
              Override
            </Button>
          )
        }
      />
      {open
        ? fields.map((f) => (
            <AutomationField
              key={f.key}
              automation={automation}
              field={f}
              entry={entry}
              projectId={null}
              rejected={rejected}
              onConfig={onConfig}
              defaults={{ value: fieldDefault(automation, f, agentDefaults) }}
              // Resetting one field keeps the others open, even when it was the last one set here.
              onReset={() => setOverriding(true)}
              // Tinted rather than indented: an indent would narrow the row past its breakpoint in a narrow pane.
              className="rounded-none bg-muted/25"
            />
          ))
        : null}
    </>
  );
}

/** Over an automation in Preview: how often it would have run this week, its runs, and Turn on. */
function PreviewNotice({
  count,
  automation,
  disabled,
  onTurnOn,
}: {
  count: number;
  automation: string;
  disabled: boolean;
  onTurnOn: () => void;
}) {
  return (
    <div className="px-3 sm:px-4">
      <Alert variant="warning">
        <EyeIcon />
        {/* The buttons sit under the text, so a narrow detail pane doesn't squeeze it into a column. */}
        <AlertDescription>
          <p>{previewHint(count)}</p>
          <div className="mt-1.5 flex flex-wrap items-center gap-1">
            <EditingControls needsManage>
              <Button size="xs" variant="warning-outline" disabled={disabled} onClick={onTurnOn}>
                Turn on
              </Button>
            </EditingControls>
            {count > 0 ? <RunHistoryLink automation={automation} label="See them" size="xs" /> : null}
          </div>
        </AlertDescription>
      </Alert>
    </div>
  );
}

/** The rest of an automation's settings, closed until asked for; its header counts what isn't the default. */
function AdvancedSection({
  changed,
  fields,
  children,
}: {
  /** How many fields in it differ from their default. */
  changed: number;
  fields: string[];
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <section className="px-3 sm:px-4">
      <Collapsible
        open={open}
        onOpenChange={setOpen}
        className="rounded-xl border border-border/60 bg-card/40 shadow-xs/5"
      >
        <CollapsibleTrigger className="flex w-full cursor-pointer items-center gap-2 px-3 py-3 text-left outline-none hover:bg-muted/25 focus-visible:ring-2 focus-visible:ring-ring rounded-xl sm:px-4">
          <ChevronRightIcon
            aria-hidden
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none",
              open && "rotate-90",
            )}
          />
          <span className="text-sm text-foreground">Advanced</span>
          {/* The names truncate; the count after them never does. */}
          <span className="flex min-w-0 flex-1 gap-1 text-xs text-muted-foreground">
            <span className="min-w-0 truncate">{fields.join(", ")}</span>
            {changed > 0 ? <span className="shrink-0 text-info-foreground">· {changed} changed</span> : null}
          </span>
        </CollapsibleTrigger>
        <EditingControls needsManage>
          <CollapsiblePanel className="border-t border-border/50 [&>div>*+*]:border-t [&>div>*+*]:border-border/50">
            <div>{children}</div>
          </CollapsiblePanel>
        </EditingControls>
      </Collapsible>
    </section>
  );
}

/** A custom automation's own actions in the header: Export and Delete (Edit has a row of its own). */
function CustomActions({ custom }: { custom: CustomAutomation }) {
  const remove = useDeleteCustomAutomation();
  const [deleting, setDeleting] = useState(false);
  return (
    <>
      <ExportAutomationButton custom={custom} />
      <EditingControls needsManage>
        <Button size="xs" variant="ghost-destructive" onClick={() => setDeleting(true)}>
          Delete
        </Button>
      </EditingControls>
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={`Delete ${custom.name}?`}
        description="Its switches go with it. Its past runs stay in the history."
        confirmLabel="Delete"
        onConfirm={() => remove.mutate(custom.id)}
      />
    </>
  );
}

/** The custom automation behind a catalogue entry, or null for a built-in. */
export function customOf(customs: readonly CustomAutomation[] | undefined, key: string): CustomAutomation | null {
  const id = customAutomationId(key);
  return id ? (customs?.find((c) => c.id === id) ?? null) : null;
}

/**
 * The projects that set some of this automation's settings for themselves, which apply over the board's there (set
 * through MCP or an older version of the board), each with a way back to the board's.
 */
function ProjectsOwnSettings({ automation }: { automation: SailAutomation }) {
  const projects = useBoard().data?.projects.filter((p) => p.archivedAt === null) ?? [];
  const scopes = useSailProjectScopes(projects.map((p) => p.id));
  const own = projects.flatMap((project, i) => {
    const config = scopes[i]?.data?.find((e) => e.automation === automation.key)?.config ?? {};
    const label = ownSettingsLabel(automation, config);
    return label ? [{ project, label }] : [];
  });
  if (own.length === 0) return null;
  return (
    <DetailSection title="Projects' own settings">
      {own.map(({ project, label }) => (
        <OwnSettingsRow key={project.id} automation={automation} project={project} label={label} />
      ))}
    </DetailSection>
  );
}

function OwnSettingsRow({
  automation,
  project,
  label,
}: {
  automation: SailAutomation;
  project: { id: string; title: string };
  label: string;
}) {
  const reset = useSetSailScope(project.id);
  return (
    <SettingsRow
      title={project.title}
      description={`Sets its own ${label}, which apply there over those for all projects.`}
      control={
        <EditingControls needsManage>
          <Button
            size="xs"
            variant="outline"
            aria-label={`Clear ${automation.title}'s own settings for ${project.title}`}
            disabled={reset.isPending}
            onClick={() => reset.mutate({ automation: automation.key, config: () => ({}) })}
          >
            Clear own settings
          </Button>
        </EditingControls>
      }
    />
  );
}

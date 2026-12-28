// Settings → Custom hand-offs: the user's saved prompts for the tasks' hand-off menus. The same split card as
// Skills: the hand-offs down the left in menu order (drag to reorder), coloured by what each starts, and the selected
// one's editor on the right, with its prompt behind a button. Every edit saves as it is made. See docs/features/agent-handoff.md#custom-hand-offs.
import {
  CUSTOM_HANDOFF_PLACEHOLDERS,
  CUSTOM_HANDOFFS_MAX,
  customHandoffModel,
  HandoffTarget,
  handoffTargetHarness,
  handoffTargetLabel,
  type AppSettings,
  type CustomHandoff,
  type CustomHandoffWorkspace,
  type Project,
} from "@repo/contracts";
import { closestCenter, DndContext, type DragEndEvent } from "@dnd-kit/core";
import { restrictToParentElement, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { ChevronDownIcon, FileTextIcon, GripVerticalIcon, PlusIcon } from "lucide-react";
import { useRef, useState } from "react";
import { HandoffTargetIcon } from "~/components/handoff/CustomHandoffMenu";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { ModelChoicePicker } from "~/components/models/ModelChoicePicker";
import { InsertChips, type Inserter } from "~/components/sail/InsertChips";
import type { InsertChip } from "~/components/sail/insertChips.logic";
import { ScriptEditor } from "~/components/sail/ScriptEditor";
import { offeredHandoffTargets, shownProviders } from "../providers.logic";
import { ConfirmDialog } from "~/components/task/ConfirmDialog";
import { useSortableSensors } from "~/hooks/useSortableSensors";
import { DragKeys } from "~/components/shared/DragKeys";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Menu, MenuCheckboxItem, MenuPopup, MenuSeparator, MenuTrigger } from "~/components/ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "~/components/ui/select";
import { Switch } from "~/components/ui/switch";
import { cn } from "~/lib/utils";
import { useReadOnly } from "~/state/connection";
import { useUpdateSettings } from "~/state/mutations";
import { useBoard } from "~/state/queries";
import { useSettingsNav } from "~/state/ui";
import { BlurInput } from "../shell/BlurInput";
import {
  createHandoffEdits,
  handoffDoes,
  handoffGist,
  handoffOfTarget,
  handoffProjectsLabel,
  nextHandoffId,
  saveHandoffEdit,
  selectedHandoff,
  WORKSPACE_OPTIONS,
  type HandoffEdit,
} from "../customHandoffs.logic";
import { CardHeading } from "~/components/shared/CardGroup";
import { SETTINGS_PICKER_WIDTH, SettingsNote, SettingsRow, SettingsSubsection } from "../shell/settingsLayout";
import {
  CONTROL_PICKER,
  DetailBody,
  DetailHeader,
  DetailSection,
  SplitBack,
  SplitCard,
  SplitList,
  SplitListAction,
  SplitListItem,
} from "./SplitCard";
import { useSplitDetail } from "./useSplitScroll";

/** What the section reads, so a change elsewhere doesn't re-render it. */
export type HandoffsSettings = Pick<
  AppSettings,
  "customHandoffs" | "providers" | "modelTiers" | "modelProfiles" | "operationModels"
>;

/** Picks HandoffsSettings for useSettingsSelect. */
export const selectHandoffsSettings = ({
  customHandoffs,
  providers,
  modelTiers,
  modelProfiles,
  operationModels,
}: AppSettings): HandoffsSettings => ({ customHandoffs, providers, modelTiers, modelProfiles, operationModels });

const NO_PROJECTS: Project[] = [];
const dragModifiers = [restrictToVerticalAxis, restrictToParentElement];

export function CustomHandoffsSection({ settings }: { settings: HandoffsSettings }) {
  const handoffs = settings.customHandoffs;
  const board = useBoard().data;
  const projects = board?.projects.filter((p) => p.archivedAt === null) ?? NO_PROJECTS;
  const updateSettings = useUpdateSettings();
  const edits = useRef(createHandoffEdits()).current;
  // mutateAsync, since mutate's per-call callbacks only run for the latest of overlapping saves, and each must settle.
  const save = (edit: HandoffEdit) => void saveHandoffEdit(edits, updateSettings.mutateAsync, handoffs, edit);

  // The hand-off the user picked; a reload keeps the one in the URL hash, and a link to one (search) picks it.
  const [picked, setPicked] = useState<string | null>(() =>
    handoffOfTarget(decodeURIComponent(window.location.hash.slice(1))),
  );
  const split = useSplitDetail(picked !== null);
  const open = (id: string) => {
    setPicked(id);
    split.open();
  };
  const target = useSettingsNav((s) => s.scrollTarget);
  const [followed, setFollowed] = useState<number | null>(null);
  if (target && target.nonce !== followed) {
    setFollowed(target.nonce);
    const id = handoffOfTarget(target.id);
    if (id) setPicked(id);
    split.follow(id !== null);
  }
  const selected = selectedHandoff(picked, handoffs);

  const add = () => {
    const id = nextHandoffId(handoffs);
    // Selected before the save returns: the list gives the new hand-off this id.
    open(id);
    save({ kind: "add", id });
  };
  const sensors = useSortableSensors();
  const onDragEnd = ({ active, over }: DragEndEvent) => {
    if (over && active.id !== over.id) save({ kind: "reorder", id: String(active.id), overId: String(over.id) });
  };
  const full = handoffs.length >= CUSTOM_HANDOFFS_MAX;
  const whatFor = (
    <SettingsNote>Save a prompt you send often, and start it from any task's hand-off menu.</SettingsNote>
  );

  return (
    <SettingsSubsection id="agents.handoffs">
      <section className="space-y-2.5">
        <CardHeading title="Custom hand-offs" />
        <SplitCard
          detailOpen={split.opened && selected !== null}
          list={
            <div ref={split.list} className="[&>*+*]:border-t [&>*+*]:border-border/50">
              {handoffs.length > 0 ? (
                <SplitList label="Custom hand-offs, in menu order">
                  <DndContext
                    sensors={sensors}
                    collisionDetection={closestCenter}
                    modifiers={dragModifiers}
                    onDragEnd={onDragEnd}
                  >
                    <DragKeys />
                    <SortableContext items={handoffs.map((h) => h.id)} strategy={verticalListSortingStrategy}>
                      {handoffs.map((handoff) => (
                        <HandoffRow
                          key={handoff.id}
                          handoff={handoff}
                          selected={handoff.id === selected?.id}
                          onSelect={() => open(handoff.id)}
                        />
                      ))}
                    </SortableContext>
                  </DndContext>
                </SplitList>
              ) : null}
              <EditingControls className="shrink-0">
                <SplitListAction
                  icon={<PlusIcon className="size-4 shrink-0" />}
                  label={full ? `Add hand-off (${CUSTOM_HANDOFFS_MAX} at most)` : "Add hand-off"}
                  disabled={full}
                  onClick={add}
                />
              </EditingControls>
              {/* A phone hides the detail, and with it what this page is for. */}
              {selected ? null : <div className="@min-[48rem]/split:hidden">{whatFor}</div>}
            </div>
          }
        >
          {selected ? (
            // Keyed per hand-off, so a field left mid-edit doesn't carry its draft into the next one's field.
            <HandoffEditor
              key={selected.id}
              handoff={selected}
              settings={settings}
              projects={projects}
              save={(patch) => save({ kind: "change", id: selected.id, patch })}
              remove={() => {
                save({ kind: "remove", id: selected.id });
                split.back();
              }}
              onBack={split.back}
            />
          ) : (
            whatFor
          )}
        </SplitCard>
      </section>
    </SettingsSubsection>
  );
}

/** The colour a hand-off's tile takes from what it starts; the ones without their own are plain. */
const TILE: Partial<Record<CustomHandoff["target"], string>> = {
  "t3-code": "bg-info/12 dark:bg-info/20",
  "claude-code": "bg-warning/14 dark:bg-warning/20",
  antigravity: "bg-success/12 dark:bg-success/20",
};

function HandoffTile({ target, large = false }: { target: CustomHandoff["target"]; large?: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-lg",
        large ? "size-10" : "size-7",
        TILE[target] ?? "bg-foreground/8 dark:bg-foreground/12",
      )}
    >
      <HandoffTargetIcon target={target} className={large ? "size-5 sm:size-5" : "size-4 sm:size-4"} />
    </span>
  );
}

/** One hand-off in the list: what it starts, its name over how it starts, and a grip to drag it by. */
function HandoffRow({
  handoff,
  selected,
  onSelect,
}: {
  handoff: CustomHandoff;
  selected: boolean;
  onSelect: () => void;
}) {
  const { setNodeRef, setActivatorNodeRef, transform, transition, isDragging, attributes, listeners } = useSortable({
    id: handoff.id,
    disabled: useReadOnly(),
  });
  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn("relative", isDragging && "z-10 bg-card shadow-md")}
    >
      <SplitListItem
        id={`agents.handoffs.${handoff.id}`}
        icon={<HandoffTile target={handoff.target} />}
        title={handoff.name}
        subtitle={handoff.skipDialog ? "Starts at once" : "Opens the dialog"}
        selected={selected}
        onSelect={onSelect}
        trailing={
          <EditingControls>
            <button
              type="button"
              ref={setActivatorNodeRef}
              aria-label={`Reorder ${handoff.name}`}
              title={`${handoffTargetLabel(handoff.target)}. Drag to reorder.`}
              className="-me-1.5 flex h-9 w-6 shrink-0 cursor-grab touch-none items-center justify-center rounded-md text-muted-foreground/60 outline-none hover:text-foreground focus-visible:text-foreground focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing"
              {...attributes}
              {...listeners}
            >
              <GripVerticalIcon aria-hidden className="size-3.5" />
            </button>
          </EditingControls>
        }
      />
    </div>
  );
}

function HandoffEditor({
  handoff,
  settings,
  projects,
  save,
  remove,
  onBack,
}: {
  handoff: CustomHandoff;
  settings: HandoffsSettings;
  projects: readonly Project[];
  save: (patch: Partial<Omit<CustomHandoff, "id">>) => void;
  remove: () => void;
  onBack: () => void;
}) {
  const harness = handoffTargetHarness(handoff.target);
  const targets = offeredHandoffTargets(handoff.target);
  // Without a provider there is no Models section to set a tier in, so only a saved choice shows.
  const picksModel = shownProviders(settings.providers).length > 0 || handoff.model !== "inherit";
  const { warning } = customHandoffModel(handoff, null, settings);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  return (
    <DetailBody>
      <ConfirmDialog
        open={confirmingDelete}
        onOpenChange={setConfirmingDelete}
        title={`Delete ${handoff.name}?`}
        description="It goes from every task's hand-off menu. Threads and sessions it started are kept."
        confirmLabel="Delete"
        onConfirm={remove}
      />
      <SplitBack label="Custom hand-offs" onBack={onBack} />
      <DetailHeader
        icon={<HandoffTile target={handoff.target} large />}
        title={handoff.name}
        subtitle={handoffDoes(handoff)}
        actions={
          <EditingControls>
            <Button size="xs" variant="ghost-destructive" onClick={() => setConfirmingDelete(true)}>
              Delete
            </Button>
          </EditingControls>
        }
      />
      <DetailSection title="Hand-off">
        <SettingsRow
          title="Name in the menu"
          control={
            <EditingControls>
              <BlurInput
                size="sm"
                className={cn("w-full", SETTINGS_PICKER_WIDTH)}
                aria-label="Hand-off name"
                value={handoff.name}
                onSave={(name) => save({ name })}
              />
            </EditingControls>
          }
        />
        <SettingsRow
          title="Starts"
          description="What a click on it starts."
          control={
            <EditingControls>
              <Select
                items={targets.map((value) => ({
                  value,
                  label: handoffTargetLabel(value),
                }))}
                value={handoff.target}
                onValueChange={(value) => {
                  const next = HandoffTarget.safeParse(value);
                  if (next.success) save({ target: next.data });
                }}
              >
                <SelectTrigger size="sm" className={cn("w-full min-w-0", SETTINGS_PICKER_WIDTH)} aria-label="Starts">
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup alignItemWithTrigger={false}>
                  {targets.map((value) => (
                    <SelectItem key={value} value={value}>
                      <span className="flex items-center gap-2">
                        <HandoffTargetIcon target={value} className="size-4 sm:size-4" />
                        {handoffTargetLabel(value)}
                      </span>
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </EditingControls>
          }
        />
        <PromptRow handoff={handoff} onSave={(prompt) => save({ prompt })} />
      </DetailSection>
      <EditingControls>
        <DetailSection title="Launch">
          <SettingsRow
            title="Runs in"
            description={
              handoff.workspace === "task_worktree"
                ? "The worktree the task's work is in. When it has none yet, a new one is made."
                : handoff.workspace === "current"
                  ? "The project's own folder, on whatever branch is checked out."
                  : "A new worktree from the default branch, or the epic's branch."
            }
            control={
              <Select
                items={WORKSPACE_OPTIONS}
                value={handoff.workspace}
                onValueChange={(value) => {
                  const next = WORKSPACE_OPTIONS.find((o) => o.value === value);
                  if (next) save({ workspace: next.value satisfies CustomHandoffWorkspace });
                }}
              >
                <SelectTrigger size="sm" className={cn("w-full min-w-0", SETTINGS_PICKER_WIDTH)} aria-label="Runs in">
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup alignItemWithTrigger={false}>
                  {WORKSPACE_OPTIONS.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            }
          />
          <SettingsRow
            title="Start without the dialog"
            description={
              handoff.skipDialog
                ? `A click starts it straight away, on ${picksModel ? "the model below" : "the task's own model"}.${harness ? "" : " Access never goes above T3 Code's default."}`
                : "A click opens the launch dialog with all of this filled in, to change before sending."
            }
            control={
              <Switch
                aria-label="Start without the dialog"
                checked={handoff.skipDialog}
                onCheckedChange={(skipDialog) => save({ skipDialog })}
              />
            }
          />
          {picksModel ? (
            <SettingsRow
              title="Model"
              description={handoff.skipDialog ? "Used for every launch." : "Picked in the dialog when it opens."}
              info="Task's model runs each task on what a plain hand-off of it would: a custom model one of its labels picks, else its suggested tier. A tier or a custom model uses the model set for it in Models."
              status={
                warning ? (
                  <span role="note" className="text-warning-foreground">
                    {warning}
                  </span>
                ) : null
              }
              control={
                <ModelChoicePicker
                  op="launch"
                  value={handoff.model}
                  inherit={{ label: "Task's model", detail: "A label's custom model, else the suggested tier" }}
                  // A CLI can only start on its own models; T3 Code's come from the tier or custom model picked.
                  lockedProvider={harness}
                  ariaLabel={`${handoff.name} model`}
                  size="sm"
                  className={CONTROL_PICKER}
                  onChange={(model) => save({ model: model ?? "inherit" })}
                />
              }
            />
          ) : null}
          <SettingsRow
            title="Show on"
            description="The projects whose tasks offer it."
            control={
              <ProjectsPicker
                value={handoff.projectIds}
                projects={projects}
                onChange={(projectIds) => save({ projectIds })}
              />
            }
          />
        </DetailSection>
      </EditingControls>
    </DetailBody>
  );
}

const PROMPT_CHIPS: readonly InsertChip[] = CUSTOM_HANDOFF_PLACEHOLDERS.map((text) => {
  const label = text.replace(/[{}]/g, "");
  return { label, tone: "task", options: [{ label, text, also: null }] };
});

/** What the prompt asks for, in a line or two, with the whole of it behind Edit, or View on a board that takes no edits. */
function PromptRow({ handoff, onSave }: { handoff: CustomHandoff; onSave: (prompt: string) => void }) {
  const [open, setOpen] = useState(false);
  const readOnly = useReadOnly();
  return (
    <>
      <SettingsRow
        title="Prompt"
        description={
          <span className="line-clamp-2">
            {handoffGist(handoff.prompt) || "Nothing yet, so the agent only gets the task."}
          </span>
        }
        control={
          <Button
            size="sm"
            variant="outline"
            aria-label={readOnly ? "View the prompt" : "Edit the prompt"}
            onClick={() => setOpen(true)}
          >
            <FileTextIcon />
            {readOnly ? "View" : "Edit"}
          </Button>
        }
      />
      <PromptDialog handoff={handoff} open={open} onOpenChange={setOpen} onSave={onSave} />
    </>
  );
}

function PromptDialog({
  handoff,
  open,
  onOpenChange,
  onSave,
}: {
  handoff: CustomHandoff;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: (prompt: string) => void;
}) {
  // What the user typed; null shows the prompt as it is saved, a change made elsewhere meanwhile too.
  const [draft, setDraft] = useState<string | null>(null);
  const inserter = useRef<Inserter>(null);
  // The window is in a portal, outside the page's EditingControls.
  const readOnly = useReadOnly();
  const text = draft ?? handoff.prompt;
  const show = (next: boolean) => {
    if (!next) setDraft(null);
    onOpenChange(next);
  };
  return (
    <Dialog open={open} onOpenChange={show}>
      <DialogPopup className="max-w-3xl">
        <DialogHeader>
          <div className="flex items-center gap-3">
            <HandoffTile target={handoff.target} />
            <DialogTitle>{handoff.name}</DialogTitle>
          </div>
          <DialogDescription>
            The first message the agent gets. Without {"{{task}}"} in it, the task's reference goes at the top.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <ScriptEditor
            language="markdown"
            readOnly={readOnly}
            label={`${handoff.name} prompt`}
            value={text}
            onChange={setDraft}
            inserter={inserter}
            header={
              readOnly ? undefined : (
                <InsertChips chips={PROMPT_CHIPS} onInsert={(value) => inserter.current?.insert(value)} />
              )
            }
          />
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="ghost" />}>{readOnly ? "Close" : "Cancel"}</DialogClose>
          {readOnly ? null : (
            <Button
              disabled={text === handoff.prompt}
              onClick={() => {
                onSave(text);
                show(false);
              }}
            >
              Save
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/** Which projects a hand-off is shown on: all of them, or the ones ticked. */
function ProjectsPicker({
  value,
  projects,
  onChange,
}: {
  value: string[] | null;
  projects: readonly Project[];
  onChange: (next: string[] | null) => void;
}) {
  const toggle = (id: string, on: boolean) => {
    const current = (value ?? []).filter((p) => p !== id);
    onChange(on ? [...current, id] : current);
  };
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            size="sm"
            variant="outline"
            aria-label="Show on"
            className={cn("w-full min-w-0 justify-between font-normal", SETTINGS_PICKER_WIDTH)}
          />
        }
      >
        <span className="truncate">{handoffProjectsLabel(value, projects)}</span>
        <ChevronDownIcon aria-hidden className="-me-1 size-3.5 opacity-60" />
      </MenuTrigger>
      <MenuPopup align="end" className="min-w-56">
        <MenuCheckboxItem checked={value === null} onCheckedChange={() => onChange(null)}>
          All projects
        </MenuCheckboxItem>
        {projects.length ? <MenuSeparator /> : null}
        {projects.map((project) => (
          <MenuCheckboxItem
            key={project.id}
            checked={value?.includes(project.id) ?? false}
            onCheckedChange={(on) => toggle(project.id, on)}
          >
            <span className="block truncate">{project.title}</span>
          </MenuCheckboxItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}

import type { FilterKey } from "@repo/contracts";
import { TASK_STATUSES } from "@repo/contracts";
import {
  BookmarkIcon,
  CalendarIcon,
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CircleDashedIcon,
  EyeIcon,
  FolderIcon,
  GroupIcon,
  LayersIcon,
  MinusIcon,
  SailboatIcon,
  TagIcon,
  type LucideIcon,
} from "lucide-react";
import { useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { isEmptyView } from "~/components/board/boardFilters.logic";
import { useBoardFilterParams, useBoardFilters } from "~/components/board/boardNavigation";
import { LabelChip, useLabelColors } from "~/components/labels/LabelChip";
import { StatusMark } from "~/components/list/StatusMark";
import { useTasksView } from "~/components/list/useTasksView";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { OnlyForProjects, useOnlyForProjects } from "~/components/views/OnlyForProjects";
import { activeView, canAddView, viewNameError } from "~/components/views/views.logic";
import { cn } from "~/lib/utils";
import { useHoldsDraft } from "~/lib/drafts";
import { useFilterPanel, useListView } from "~/state/ui";
import { useSavedViews, useViewActions } from "~/state/views";
import { MistakeNotes } from "./FilterNotes";
import { CATEGORIES, choicesOf, labelsInUse, type CategoryId, type Choice } from "./filterSuggest.logic";
import { filterCount, isDateKey, valueName, valueState, valueText, type FilterTerm } from "./filterTerms.logic";
import type { FilterField } from "./useFilterField";
import { useCountedTasks } from "./useFilterNames";
import { useCountTasks } from "./useMatchCount";

const ICONS: Record<CategoryId, LucideIcon> = {
  show: EyeIcon,
  status: CircleDashedIcon,
  label: TagIcon,
  epic: GroupIcon,
  tier: LayersIcon,
  sail: SailboatIcon,
  updated: CalendarIcon,
  created: CalendarIcon,
  due: CalendarIcon,
  project: FolderIcon,
};

const ROW =
  "flex w-full min-h-7.5 shrink-0 cursor-pointer items-center gap-2 rounded-md px-2 text-start text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset max-md:min-h-11.5 max-md:text-base";

const isOf = (category: CategoryId, key: FilterKey): boolean =>
  (CATEGORIES.find((c) => c.id === category)!.keys as ReadonlyArray<FilterKey>).includes(key);

/** Up and Down go through the rows of a side, Left and Right to the other one. */
function stepThroughRows(event: KeyboardEvent<HTMLElement>) {
  if (event.altKey || event.ctrlKey || event.metaKey) return;
  const row = (event.target as HTMLElement).closest<HTMLElement>("[data-filter-row]");
  const side = row?.closest<HTMLElement>("[data-filter-side]");
  if (!row || !side) return;
  const rows = [...side.querySelectorAll<HTMLElement>("[data-filter-row]")];
  const at = rows.indexOf(row);
  const across = (name: string) => {
    const other = event.currentTarget.querySelector(`[data-filter-side="${name}"]`);
    return (
      other?.querySelector<HTMLElement>("[data-filter-row][aria-current]") ??
      other?.querySelector<HTMLElement>("[data-filter-row]")
    );
  };
  const target =
    event.key === "ArrowDown"
      ? rows[at + 1]
      : event.key === "ArrowUp"
        ? rows[at - 1]
        : event.key === "ArrowRight" && side.dataset.filterSide === "kinds"
          ? across("choices")
          : event.key === "ArrowLeft" && side.dataset.filterSide === "choices"
            ? across("kinds")
            : undefined;
  if (!target) return;
  event.preventDefault();
  target.focus();
}

/**
 * The panel under the field on a computer: the kinds of filter and the saved views, and beside them the choices.
 * `onNamed` runs once the box a view is named in has gone, with the focus in it.
 */
export function FilterPanel({ field, onNamed }: { field: FilterField; onNamed: () => void }) {
  const category = useFilterPanel((s) => s.category);
  const setCategory = useFilterPanel((s) => s.setCategory);
  return (
    <>
      <MistakeNotes field={field} className="p-2 pb-0" />
      {/* oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- the arrow keys go through the rows, which are buttons */}
      <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,11.5rem)_minmax(0,1fr)]" onKeyDown={stepThroughRows}>
        <div
          data-filter-side="kinds"
          className="flex flex-col overflow-y-auto overscroll-contain border-e border-border/65 p-1.5"
        >
          {CATEGORIES.map(({ id, label }) => (
            <KindRow
              key={id}
              id={id}
              label={label}
              field={field}
              current={id === category}
              onClick={() => setCategory(id)}
            />
          ))}
          <ViewRows field={field} />
        </div>
        <div data-filter-side="choices" className="flex min-h-0 flex-col p-1.5">
          <Choices category={category} field={field} />
        </div>
      </div>
      <PanelFooter field={field} onNamed={onNamed} />
    </>
  );
}

/** The same on a phone, one page at a time: the kinds, then the choices of the one that was tapped. */
export function PhoneFilterPanel({ field, onDone }: { field: FilterField; onDone: () => void }) {
  const [category, setCategory] = useState<CategoryId | null>(null);
  const inList = useTasksView() === "list";
  const box = useRef<HTMLDivElement>(null);
  const goTo = (next: CategoryId | null) => {
    setCategory(next);
    box.current?.scrollTo({ top: 0 });
  };
  return (
    <>
      <MistakeNotes field={field} className="px-3 pt-2" />
      <div
        ref={box}
        className={cn(
          "flex min-h-0 flex-1 flex-col px-2 py-1.5",
          category === null && "overflow-y-auto overscroll-contain",
        )}
      >
        {category === null ? (
          <>
            {CATEGORIES.map(({ id, label }) => (
              <KindRow key={id} id={id} label={label} field={field} opens onClick={() => goTo(id)} />
            ))}
            <ViewRows field={field} />
            {inList ? <TasksAs /> : null}
          </>
        ) : (
          <>
            <button
              type="button"
              onClick={() => goTo(null)}
              className={cn(ROW, "mb-1 border-b border-border/65 font-semibold")}
            >
              <ChevronLeftIcon aria-hidden className="size-4.5 text-muted-foreground" />
              {CATEGORIES.find((c) => c.id === category)!.label}
              <span className="sr-only">: back to all filters</span>
            </button>
            <Choices category={category} field={field} />
          </>
        )}
      </div>
      <PanelFooter field={field} onDone={onDone} />
    </>
  );
}

/** What is chosen of a kind: its name when there is one, else how many. */
function chosenText(terms: ReadonlyArray<FilterTerm>, id: CategoryId, field: FilterField): string {
  const chosen = terms
    .filter((term) => isOf(id, term.key))
    .flatMap(({ key, values, not }) =>
      values.map((value) => `${not ? "not " : ""}${isDateKey(key) ? value : valueName(key, value, field.names)}`),
    );
  return chosen.length > 1 ? String(chosen.length) : (chosen[0] ?? "");
}

function KindRow({
  id,
  label,
  field,
  current = false,
  opens = false,
  onClick,
}: {
  id: CategoryId;
  label: string;
  field: FilterField;
  current?: boolean;
  /** Leads to a page of its own, as on a phone. */
  opens?: boolean;
  onClick: () => void;
}) {
  const Icon = ICONS[id];
  return (
    <button
      type="button"
      data-filter-row
      aria-current={current || undefined}
      onClick={onClick}
      className={cn(ROW, "whitespace-nowrap", current ? "bg-accent text-accent-foreground" : "hover:bg-accent/60")}
    >
      <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <span className="shrink-0">{label}</span>
      <span className="ms-auto min-w-0 truncate ps-1 text-xs text-primary max-md:text-sm light:text-update-foreground">
        {chosenText(field.terms, id, field)}
      </span>
      {opens ? <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" /> : null}
    </button>
  );
}

function ViewRows({ field }: { field: FilterField }) {
  const views = useSavedViews();
  const active = activeView(views, useBoardFilterParams());
  if (views.length === 0) return null;
  return (
    <>
      <p className="mt-1.5 border-t border-border/65 px-2 pt-2 pb-1 text-xs text-muted-foreground max-md:text-sm">
        Views
      </p>
      {views.map((view) => (
        <button
          key={view.id}
          type="button"
          data-filter-row
          aria-pressed={view.id === active?.id}
          onClick={() => field.apply(view)}
          className={cn(ROW, view.id === active?.id ? "bg-accent text-accent-foreground" : "hover:bg-accent/60")}
        >
          <BookmarkIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 truncate">{view.name}</span>
        </button>
      ))}
    </>
  );
}

/** On a phone's list, whether its tasks are cards or rows. A computer has a button for its row height. */
function TasksAs() {
  const compact = useListView((s) => s.compact);
  const setCompact = useListView((s) => s.setCompact);
  return (
    <div className="mt-1.5 flex min-h-13 items-center gap-2 border-t border-border/65 px-2 pt-1.5">
      <span className="flex-1 text-base">Show tasks as</span>
      <ToggleGroup
        aria-label="Show tasks as"
        value={[compact ? "rows" : "cards"]}
        onValueChange={(next) => next[0] && setCompact(next[0] === "rows")}
      >
        <Toggle value="cards">Cards</Toggle>
        <Toggle value="rows">Compact rows</Toggle>
      </ToggleGroup>
    </div>
  );
}

const NOTHING: Partial<Record<CategoryId, string>> = {
  label: "No task here has a label yet.",
  epic: "There are no epics yet.",
  project: "There are no projects yet.",
};

function Choices({ category, field }: { category: CategoryId; field: FilterField }) {
  const { names, terms } = field;
  const tasks = useCountedTasks();
  const [without, setWithout] = useState(false);
  const all = useMemo(
    () => CATEGORIES.find((c) => c.id === category)!.keys.flatMap((key) => choicesOf(key, names, tasks)),
    [category, names, tasks],
  );
  // The chosen labels first, as they may be far down. Only as the page opens, so a row stays under the pointer.
  const first = useFirstChosen(category, terms);
  const choices = useMemo(() => {
    if (category !== "label") return [...ownDates(category, terms, all), ...all];
    const chosen = terms.filter((term) => term.key === "label").flatMap((term) => term.values);
    const used = labelsInUse(all, new Set([...first, ...chosen]));
    return [...used.filter((c) => first.has(c.value)), ...used.filter((c) => !first.has(c.value))];
  }, [category, terms, all, first]);
  return (
    <>
      {category === "label" && choices.length > 0 ? (
        <div className="flex justify-end pb-1.5">
          <ToggleGroup
            aria-label="What a click on a label does"
            value={[without ? "without" : "any"]}
            onValueChange={(next) => next[0] && setWithout(next[0] === "without")}
          >
            <Toggle value="any" className="text-xs">
              Any of
            </Toggle>
            <Toggle value="without" className="text-xs">
              Without
            </Toggle>
          </ToggleGroup>
        </div>
      ) : null}
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain">
        {choices.length === 0 ? <p className="px-2 py-1.5 text-sm text-muted-foreground">{NOTHING[category]}</p> : null}
        {choices.map((choice) => (
          <ChoiceRow
            key={`${choice.key}:${choice.value}`}
            choice={choice}
            field={field}
            without={category === "label" && without}
          />
        ))}
      </div>
    </>
  );
}

/** The labels that were chosen as the page opened. */
function useFirstChosen(category: CategoryId, terms: ReadonlyArray<FilterTerm>): ReadonlySet<string> {
  const chosen = () => new Set(terms.filter((t) => t.key === "label").flatMap((t) => t.values));
  const [kept, setKept] = useState(() => ({ category, chosen: chosen() }));
  if (kept.category === category) return kept.chosen;
  const next = { category, chosen: chosen() };
  setKept(next);
  return next.chosen;
}

/** Times that were typed, which the list of usual ones doesn't have. */
const ownDates = (category: CategoryId, terms: ReadonlyArray<FilterTerm>, all: ReadonlyArray<Choice>): Choice[] =>
  terms
    .filter(({ key }) => isDateKey(key) && isOf(category, key))
    .flatMap(({ key, values }) => values.map((value) => ({ key, value, count: null })))
    .filter(({ value }) => !all.some((choice) => choice.value === value));

function ChoiceRow({ choice, field, without }: { choice: Choice; field: FilterField; without: boolean }) {
  const colors = useLabelColors();
  const { key, value, count } = choice;
  const state = valueState(field.terms, key, value);
  const status = key === "status" ? TASK_STATUSES.find((s) => s.value === value)?.value : undefined;
  const name = valueName(key, value, field.names);
  return (
    <button
      type="button"
      role="checkbox"
      data-filter-row
      aria-checked={state === "excluded" ? "mixed" : state === "wanted"}
      aria-label={state === "excluded" ? `${name}, left out` : name}
      // A press on one that is left out only lets it back in, whatever the switch above says.
      onClick={() => field.toggle(key, value, state === "excluded" || (without && state === null))}
      className={cn(ROW, "hover:bg-accent/60")}
    >
      <CheckMark state={state} />
      {status ? <StatusMark status={status} /> : null}
      {key === "label" ? (
        <LabelChip label={value} colors={colors} size="default" />
      ) : (
        <span className="min-w-0 truncate">
          {key === "epic" ? (
            <span className="text-muted-foreground tabular-nums">{valueText(key, value, field.names)} </span>
          ) : null}
          {name}
        </span>
      )}
      {count === null ? null : (
        <span className="ms-auto shrink-0 ps-2 text-xs text-muted-foreground tabular-nums max-md:text-sm">{count}</span>
      )}
    </button>
  );
}

function CheckMark({ state }: { state: "wanted" | "excluded" | null }) {
  return (
    <span
      aria-hidden
      className={cn(
        "flex size-4 shrink-0 items-center justify-center rounded-[5px] border [&_svg]:size-3 [&_svg]:stroke-3",
        state === "wanted"
          ? "border-primary bg-primary text-primary-foreground"
          : state === "excluded"
            ? "border-destructive bg-destructive text-white"
            : "border-input",
      )}
    >
      {state === "wanted" ? <CheckIcon /> : state === "excluded" ? <MinusIcon /> : null}
    </span>
  );
}

const tasksText = (count: number) => `${count} ${count === 1 ? "task" : "tasks"}`;

/** How many tasks are left, and what to do with the filters. `onDone` is a phone's, whose panel covers the tasks. */
function PanelFooter({ field, onDone, onNamed }: { field: FilterField; onDone?: () => void; onNamed?: () => void }) {
  const [naming, setNaming] = useState(false);
  const filters = useBoardFilters();
  const params = useBoardFilterParams();
  const views = useSavedViews();
  const count = useCountTasks()();
  const saved = activeView(views, params) !== null;
  const off = filterCount(filters) === 0;
  if (naming)
    return (
      <SaveView
        onDone={() => {
          setNaming(false);
          onNamed?.();
        }}
      />
    );
  const size = onDone ? "default" : "xs";
  return (
    <Foot>
      {onDone ? null : (
        <span role="status" className="flex-1 truncate text-sm text-muted-foreground">
          {tasksText(count)}
        </span>
      )}
      <Button variant="ghost" size={size} disabled={off && field.draft === ""} onClick={field.reset}>
        Reset
      </Button>
      <Button
        variant="outline"
        size={size}
        disabled={saved || isEmptyView(params) || !canAddView(views)}
        onClick={() => setNaming(true)}
      >
        {saved ? "Saved" : "Save view…"}
      </Button>
      {onDone ? (
        <Button size={size} onClick={onDone} className="ms-auto">
          Show {tasksText(count)}
        </Button>
      ) : null}
    </Foot>
  );
}

const Foot = ({ children, className }: { children: ReactNode; className?: string | undefined }) => (
  <div
    className={cn(
      "flex min-h-11 shrink-0 items-center gap-1.5 border-t border-border/65 px-3 py-1.5 max-md:min-h-15 max-md:pb-[calc(env(safe-area-inset-bottom)+--spacing(2))]",
      className,
    )}
  >
    {children}
  </div>
);

function SaveView({ onDone }: { onDone: () => void }) {
  const views = useSavedViews();
  const params = useBoardFilterParams();
  const actions = useViewActions();
  const choice = useOnlyForProjects(params, false);
  const [name, setName] = useState("");
  useHoldsDraft(name.trim() !== "");
  const error = name.trim() ? viewNameError(views, name) : null;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    // The filters can still be changed while the name is typed, down to none.
    if (!actions.pending && !choice.empty && viewNameError(views, name) === null)
      actions.save(name, choice.filters, onDone);
  };
  return (
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Escape, wherever the focus is in it
    <form
      onSubmit={submit}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        // Only the name is given up: another Escape closes the field.
        event.preventDefault();
        event.stopPropagation();
        onDone();
      }}
    >
      {error ? <p className="px-3 pt-1.5 text-xs text-destructive-foreground">{error}</p> : null}
      <div className="border-t border-border/65 px-3 pt-2 empty:hidden">
        <OnlyForProjects choice={choice} />
      </div>
      <Foot className={choice.offered ? "border-t-0" : undefined}>
        <div className="min-w-0 flex-1">
          <Input
            // oxlint-disable-next-line jsx-a11y/no-autofocus -- the field takes the place of the button that was pressed
            autoFocus
            nativeInput
            size="compact"
            value={name}
            onChange={(event) => setName(event.currentTarget.value)}
            placeholder="Name this view"
            aria-label="View name"
            aria-invalid={error !== null}
          />
        </div>
        <Button variant="ghost" size="xs" onClick={onDone}>
          Cancel
        </Button>
        <Button
          type="submit"
          size="xs"
          busy={actions.pending}
          disabled={choice.empty || !name.trim() || error !== null}
        >
          Save
        </Button>
      </Foot>
    </form>
  );
}

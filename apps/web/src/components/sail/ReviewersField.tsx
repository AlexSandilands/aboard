import { closestCenter, DndContext, type DragEndEvent } from "@dnd-kit/core";
import { restrictToParentElement, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { INHERIT, type SailField, type PrReviewerSlot } from "@repo/contracts";
import { GripVerticalIcon, PlusIcon, XIcon } from "lucide-react";
import { useState } from "react";
import { inheritDetail } from "~/components/models/choicePicker.logic";
import { ModelChoicePicker } from "~/components/models/ModelChoicePicker";
import { useSortableSensors } from "~/components/task/ManagedSections";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "~/components/ui/select";
import { useOperationSettings } from "~/state/queries";
import { cn } from "~/lib/utils";
import {
  changeReviewers,
  reviewerRows,
  reviewersPerPr,
  reviewersSummary,
  roundsOptions,
  type ReviewersChange,
} from "./reviewers.logic";

const dragModifiers = [restrictToVerticalAxis, restrictToParentElement];
const HEAD = "px-2 py-1.5 text-start text-2xs font-medium text-muted-foreground";

/**
 * Review PRs' reviewers as a table (mockup option C): each reviewer's model, its rounds, and whether it reviews every
 * task PR (the first Reviewers per PR of them) or only when a task asks for more. Drag a row's grip to reorder.
 * Every change saves the whole list; an unset list shows the one reviewer that runs then, on the Model field.
 */
export function ReviewersField({
  field,
  value,
  config,
  onSave,
}: {
  field: Extract<SailField, { kind: "reviewers" }>;
  value: unknown;
  /** The automation's config where this is set: its Model, rounds and Reviewers per PR. */
  config: Record<string, unknown>;
  onSave: (next: PrReviewerSlot[]) => void;
}) {
  const settings = useOperationSettings(field.operation);
  const sensors = useSortableSensors();
  const saved = reviewerRows(value, config[field.modelKey]);
  // A change shows at once, until its save comes back: the server's list only arrives after the PUT, and without this
  // a dropped row snaps back to where it was and then slides to its new place. It is kept while the saved list is
  // one it was made from (the list before, or an earlier change still saving), so a reply to an earlier change in a
  // quick run doesn't flash it, and anything else (another tab's change) replaces it. A rejected save remounts this.
  const [pending, setPending] = useState<{ through: string[]; rows: PrReviewerSlot[] } | null>(null);
  const savedKey = JSON.stringify(saved);
  const live = pending?.through.includes(savedKey) ? pending : null;
  const rows = live ? live.rows : saved;
  const base = typeof config[field.roundsKey] === "number" ? (config[field.roundsKey] as number) : 3;
  const perPr = reviewersPerPr(config[field.countKey], rows.length);
  const change = (next: ReviewersChange) => {
    const nextRows = changeReviewers(rows, next, field.max);
    setPending({ through: [...(live?.through ?? []), savedKey, JSON.stringify(rows)], rows: nextRows });
    onSave(nextRows);
  };
  const onDragEnd = ({ active, over }: DragEndEvent) => {
    if (over && active.id !== over.id) change({ kind: "move", id: String(active.id), overId: String(over.id) });
  };
  const inherit = settings ? { label: "Inherit", detail: inheritDetail(field.operation, {}, settings) } : null;
  const full = rows.length >= field.max;
  // Once a list is saved here, each reviewer runs on its own model and the automation's Model setting is unused.
  const listed = Array.isArray(value) && value.length > 0;
  return (
    <div className="space-y-2">
      <div className="overflow-x-auto rounded-lg border border-border/60 bg-background/40">
        {/* Around the table, not in it: it renders <div>s of its own for screen readers. */}
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          modifiers={dragModifiers}
          onDragEnd={onDragEnd}
        >
          <table className="w-full border-separate border-spacing-0 text-sm">
            <thead>
              <tr>
                <th className={cn(HEAD, "w-12 ps-2")}>#</th>
                <th className={HEAD}>Model</th>
                <th className={HEAD}>Rounds</th>
                <th className={HEAD}>Runs on</th>
                <th className={HEAD}>
                  <span className="sr-only">Remove</span>
                </th>
              </tr>
            </thead>
            <SortableContext items={rows.map((r) => r.id)} strategy={verticalListSortingStrategy}>
              <tbody>
                {rows.map((row, i) => (
                  <ReviewerRow
                    key={row.id}
                    row={row}
                    index={i}
                    every={i < perPr}
                    base={base}
                    operation={field.operation}
                    inherit={inherit}
                    removable={rows.length > 1}
                    onChange={change}
                  />
                ))}
              </tbody>
            </SortableContext>
          </table>
        </DndContext>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button size="xs" variant="outline" disabled={full} onClick={() => change({ kind: "add", model: INHERIT })}>
          <PlusIcon />
          {full ? `Add reviewer (${field.max} at most)` : "Add reviewer"}
        </Button>
        <span className="text-xs text-muted-foreground">{reviewersSummary(config[field.countKey], rows.length)}</span>
      </div>
      {listed ? (
        <p className="text-xs text-muted-foreground/80">
          Each reviewer runs on the model in its row, so the Model setting isn&apos;t used. Reset this list to go back
          to one reviewer on it.
        </p>
      ) : null}
    </div>
  );
}

function ReviewerRow({
  row,
  index,
  every,
  base,
  operation,
  inherit,
  removable,
  onChange,
}: {
  row: PrReviewerSlot;
  index: number;
  every: boolean;
  base: number;
  operation: Extract<SailField, { kind: "reviewers" }>["operation"];
  inherit: { label: string; detail: string | null } | null;
  removable: boolean;
  onChange: (change: ReviewersChange) => void;
}) {
  const { setNodeRef, setActivatorNodeRef, transform, transition, isDragging, attributes, listeners } = useSortable({
    id: row.id,
  });
  const name = `Reviewer ${index + 1}`;
  const options = roundsOptions(base);
  const cell = "border-t border-border/50 px-2 py-1.5";
  return (
    <tr
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn(isDragging && "relative z-10 bg-card shadow-md", !every && !isDragging && "[&>td]:opacity-70")}
    >
      <td className={cn(cell, "ps-1")}>
        <span className="flex items-center gap-0.5 text-xs tabular-nums text-muted-foreground">
          <button
            type="button"
            ref={setActivatorNodeRef}
            aria-label={`Reorder ${name}`}
            title="Drag to reorder"
            className="flex h-7 w-5 shrink-0 cursor-grab touch-none items-center justify-center rounded text-muted-foreground/60 outline-none hover:text-foreground focus-visible:text-foreground focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing"
            {...attributes}
            {...listeners}
          >
            <GripVerticalIcon aria-hidden className="size-3.5" />
          </button>
          {index + 1}
        </span>
      </td>
      <td className={cell}>
        <ModelChoicePicker
          op={operation}
          value={row.model}
          inherit={inherit}
          ariaLabel={`${name} model`}
          size="sm"
          className="w-full max-w-72 min-w-40"
          onChange={(next) => onChange({ kind: "model", id: row.id, model: next ?? INHERIT })}
        />
      </td>
      <td className={cell}>
        <Select
          items={options}
          value={row.rounds === null ? "default" : String(row.rounds)}
          onValueChange={(next) => {
            if (next !== null)
              onChange({ kind: "rounds", id: row.id, rounds: next === "default" ? null : Number(next) });
          }}
        >
          <SelectTrigger size="sm" className="w-36 min-w-0" aria-label={`${name} rounds`}>
            <SelectValue />
          </SelectTrigger>
          <SelectPopup>
            {options.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </td>
      <td className={cn(cell, "whitespace-nowrap")}>
        {every ? (
          <Badge variant="success" size="sm" title="Reviews every task PR (Reviewers per PR)">
            Every PR
          </Badge>
        ) : (
          <span className="text-xs text-muted-foreground" title="Only on a task that asks for more reviewers">
            On request
          </span>
        )}
      </td>
      <td className={cn(cell, "pe-1 text-end")}>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={`Remove ${name}`}
          title={removable ? `Remove ${name}` : "Review PRs needs one reviewer"}
          disabled={!removable}
          onClick={() => onChange({ kind: "remove", id: row.id })}
        >
          <XIcon />
        </Button>
      </td>
    </tr>
  );
}

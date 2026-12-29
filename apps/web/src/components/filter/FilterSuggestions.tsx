import { SearchIcon } from "lucide-react";
import { useEffect, useRef } from "react";
import { LabelChip, useLabelColors } from "~/components/labels/LabelChip";
import { StatusMark } from "~/components/list/StatusMark";
import { TASK_STATUSES } from "@repo/contracts";
import { cn } from "~/lib/utils";
import { FilterNote, MistakeNotes, NoteAction } from "./FilterNotes";
import type { Suggestion, Suggestions } from "./filterSuggest.logic";
import { termText } from "./filterTerms.logic";
import type { FilterField } from "./useFilterField";

export const SUGGESTIONS_ID = "filter-suggestions";
export const optionId = (option: Suggestion) => `filter-option-${option.id}`;

/** What the word being typed could be, under the field. The keys that move through it are the input's. */
export function FilterSuggestions({
  field,
  suggestions,
  marked,
  onChoose,
}: {
  field: FilterField;
  suggestions: Suggestions;
  /** The option Enter takes. */
  marked: Suggestion | null;
  onChoose: (option: Suggestion) => void;
}) {
  const { note, groups, more, tip } = suggestions;
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain p-1.5">
      <MistakeNotes field={field} className="mb-1" />
      {note?.kind === "no-value" ? (
        <FilterNote
          actions={
            note.use ? (
              <NoteAction onClick={() => field.pick(note.use!)}>Use {termText(note.use, field.names)}</NoteAction>
            ) : null
          }
        >
          There is no {note.key} <b>“{note.value}”</b>.
        </FilterNote>
      ) : note ? (
        <FilterNote
          actions={
            note.use ? <NoteAction onClick={() => field.typeInstead(`${note.use}:`)}>Use {note.use}:</NoteAction> : null
          }
        >
          <b>{note.key}:</b> isn’t a filter, so it is searched for as words.
        </FilterNote>
      ) : null}
      <div id={SUGGESTIONS_ID} role="listbox" aria-label="Suggestions">
        {groups.map(({ heading, options }) => (
          <div key={heading ?? "words"} role="group" aria-label={heading ?? "Search"}>
            {heading ? <p className="px-2 pt-1.5 pb-0.5 text-xs text-muted-foreground">{heading}</p> : null}
            {options.map((option) => (
              <Option
                key={option.id}
                option={option}
                marked={option.id === marked?.id}
                onChoose={() => onChoose(option)}
              />
            ))}
          </div>
        ))}
      </div>
      {more > 0 ? <p className="px-2 py-1 text-xs text-muted-foreground">{more} more: keep typing</p> : null}
      {tip ? (
        <p className="mx-1 mt-1 border-t border-border/65 px-1 pt-2 pb-1 text-xs text-muted-foreground">
          {tip === "date"
            ? "Or type your own: <14d is the last 14 days, >3w is more than 3 weeks. h, d and w work."
            : "A comma adds another. A minus in front leaves them out."}
        </p>
      ) : null}
    </div>
  );
}

function Option({ option, marked, onChoose }: { option: Suggestion; marked: boolean; onChoose: () => void }) {
  const row = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (marked) row.current?.scrollIntoView({ block: "nearest" });
  }, [marked]);
  return (
    // oxlint-disable-next-line jsx-a11y/click-events-have-key-events -- the input has the focus and its keys choose
    <div
      ref={row}
      id={optionId(option)}
      role="option"
      tabIndex={-1}
      aria-selected={marked}
      onClick={onChoose}
      className={cn(
        "flex min-h-7.5 cursor-pointer items-center gap-2 rounded-md px-2 py-0.5 text-sm max-md:min-h-11 max-md:text-base",
        marked ? "bg-accent text-accent-foreground" : "hover:bg-accent/60",
      )}
    >
      <OptionText option={option} />
    </div>
  );
}

function OptionText({ option }: { option: Suggestion }) {
  const colors = useLabelColors();
  if (option.kind === "search")
    return (
      <>
        <SearchIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 truncate">
          Search for <b>{option.words}</b>
          <span className="text-muted-foreground"> in titles, numbers, tickets, labels and descriptions</span>
        </span>
      </>
    );
  if (option.kind === "key")
    return (
      <>
        <span className="min-w-20 shrink-0 text-primary">{option.text}</span>
        <span className="min-w-0 truncate text-xs text-muted-foreground max-md:text-sm">{option.hint}</span>
      </>
    );
  const { key, value, count } = option.choice;
  const status = key === "status" ? TASK_STATUSES.find((s) => s.value === value)?.value : undefined;
  return (
    <>
      {status ? <StatusMark status={status} /> : null}
      {key === "label" ? (
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="shrink-0 text-muted-foreground">{option.term.not ? "-label:" : "label:"}</span>
          <LabelChip label={value} colors={colors} size="default" />
        </span>
      ) : (
        <>
          <span className="min-w-20 shrink-0 text-primary">{option.code}</span>
          <span className="min-w-0 truncate text-xs text-muted-foreground max-md:text-sm">{option.name}</span>
        </>
      )}
      {count === null ? null : (
        <span className="ms-auto shrink-0 ps-2 text-xs text-muted-foreground tabular-nums">{count}</span>
      )}
    </>
  );
}

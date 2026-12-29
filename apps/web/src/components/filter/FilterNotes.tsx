import { TriangleAlertIcon } from "lucide-react";
import type { FilterKey } from "@repo/contracts";
import type { ReactNode } from "react";
import { cn } from "~/lib/utils";
import {
  isDateKey,
  mistakeFix,
  termText,
  typedValues,
  type FilterNames,
  type Mistake,
  type WrongValue,
} from "./filterTerms.logic";
import type { FilterField } from "./useFilterField";

/** A line about something typed that isn't as it was meant, with what puts it right. */
export function FilterNote({ children, actions }: { children: ReactNode; actions?: ReactNode }) {
  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md bg-warning-surface px-2.5 py-1.5 text-xs text-warning-foreground max-md:text-sm"
    >
      <TriangleAlertIcon aria-hidden className="size-3.5 shrink-0" />
      <span className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
      {actions}
    </div>
  );
}

export function NoteAction({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="cursor-pointer rounded-sm font-semibold underline underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-9"
    >
      {children}
    </button>
  );
}

const NOUNS: Partial<Record<FilterKey, string>> = {
  status: "status",
  label: "label",
  epic: "epic",
  project: "project",
  tier: "model tier",
};

/** Why a value of a typed filter can't be applied, as a sentence. */
export function WhyNot({ filter: { key, not }, wrong }: { filter: Pick<Mistake, "key" | "not">; wrong: WrongValue }) {
  const { value, why } = wrong;
  if (why === "one-value") return <>Only one {isDateKey(key) ? "time" : NOUNS[key]} can be chosen.</>;
  if (why === "apart")
    return (
      <>
        Each <b>{key}:</b> goes on its own: a task must pass them all.
      </>
    );
  if (why === "no-minus")
    return (
      <>
        <b>
          {key}:{value}
        </b>{" "}
        can’t be left out.
      </>
    );
  if (value === "")
    return (
      <>
        Nothing is after <b>{key}:</b>
      </>
    );
  if (isDateKey(key))
    return (
      <>
        <b>“{value}”</b> isn’t a time such as {key === "due" ? "overdue or " : ""}&lt;7d.
      </>
    );
  if (NOUNS[key])
    return (
      <>
        There is no {NOUNS[key]} <b>“{value}”</b>.
      </>
    );
  return (
    <>
      There is no filter{" "}
      <b>
        {not ? "-" : ""}
        {key}:{value}
      </b>
      .
    </>
  );
}

/** A line for each typed filter that can't be applied, with the nearest one that can. */
export function MistakeNotes({ field, className }: { field: FilterField; className?: string }) {
  if (field.mistakes.length === 0) return null;
  return (
    <div className={cn("flex flex-col gap-1", className)}>
      {field.mistakes.map((mistake) => (
        <MistakeNote key={mistake.token} mistake={mistake} field={field} />
      ))}
    </div>
  );
}

function MistakeNote({ mistake, field }: { mistake: Mistake; field: FilterField }) {
  const fix = mistakeFix(mistake, field.names);
  return (
    <FilterNote
      actions={
        <>
          {fix ? (
            <NoteAction onClick={() => field.removeMistake(mistake, fix)}>
              {mistake.wrong === null ? "Apply it" : `Use ${fixedText(mistake, field.names)}`}
            </NoteAction>
          ) : null}
          <NoteAction onClick={() => field.removeMistake(mistake)}>Remove</NoteAction>
        </>
      }
    >
      {mistake.wrong === null ? (
        <>
          Not applied: <b>{mistake.token}</b>
        </>
      ) : (
        <>
          Not applied. <WhyNot filter={mistake} wrong={mistake.wrong} />
        </>
      )}
    </FilterNote>
  );
}

function fixedText(mistake: Mistake, names: FilterNames): string {
  const fix = mistakeFix(mistake, names);
  if (!fix) return "";
  const text = termText(fix, names);
  return typedValues(mistake.token).length > 1 ? text : text.slice(text.indexOf(":") + 1);
}

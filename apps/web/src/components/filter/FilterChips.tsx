import { XIcon } from "lucide-react";
import type { ReactNode } from "react";
import { useLabelColors } from "~/components/labels/LabelChip";
import { labelHue, labelStyle } from "~/components/labels/labels.logic";
import { cn } from "~/lib/utils";
import { termText, valueName, valueText, type FilterNames, type FilterTerm, type Mistake } from "./filterTerms.logic";

/** A filter in the field or under a phone's top bar: a press makes it text to edit, the × takes it off. */
function Chip({
  name,
  title,
  wrong = false,
  large,
  onEdit,
  onRemove,
  children,
}: {
  /** As it is typed: what the buttons are called. */
  name: string;
  title: string;
  wrong?: boolean;
  /** Under a phone's top bar, for a finger. */
  large: boolean;
  onEdit: () => void;
  onRemove: () => void;
  children: ReactNode;
}) {
  return (
    <span
      className={cn(
        "inline-flex max-w-64 min-w-0 shrink-0 items-center",
        large ? "h-8 rounded-md text-sm" : "h-5.5 rounded-sm text-xs",
        wrong
          ? "bg-warning-surface text-warning-foreground ring-1 ring-warning/45 ring-inset"
          : "bg-secondary text-secondary-foreground",
      )}
    >
      <button
        type="button"
        title={title}
        aria-label={`Edit ${name}`}
        onClick={onEdit}
        className={cn(
          "h-full min-w-0 cursor-pointer truncate rounded-s-[inherit] pe-0.5 outline-none focus-visible:ring-2 focus-visible:ring-ring",
          large ? "ps-2.5" : "ps-1.75",
        )}
      >
        {children}
      </button>
      <button
        type="button"
        aria-label={`Remove ${name}`}
        onClick={onRemove}
        className={cn(
          "flex h-full shrink-0 cursor-pointer items-center justify-center rounded-e-[inherit] opacity-65 outline-none hover:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring",
          large ? "w-8" : "w-5",
        )}
      >
        <XIcon aria-hidden className={large ? "size-3.5" : "size-3"} />
      </button>
    </span>
  );
}

export function TermChip({
  term,
  names,
  large = false,
  onEdit,
  onRemove,
}: {
  term: FilterTerm;
  names: FilterNames;
  large?: boolean;
  onEdit: () => void;
  onRemove: () => void;
}) {
  const colors = useLabelColors();
  const { key, values, not } = term;
  const words = values.map((value) => valueName(key, value, names)).join(", ");
  return (
    <Chip
      name={termText(term, names)}
      title={not ? `Without ${words}` : words}
      large={large}
      onEdit={onEdit}
      onRemove={onRemove}
    >
      {not ? <span className="font-semibold text-destructive-foreground">−</span> : null}
      <span className="text-muted-foreground">{key}:</span>
      {values.map((value, index) => (
        <span key={value}>
          {index > 0 ? ", " : null}
          {key === "label" ? (
            <span
              style={labelStyle(labelHue(value, colors))}
              className="font-medium text-[color-mix(in_srgb,var(--label)_55%,var(--foreground))]"
            >
              {value}
            </span>
          ) : (
            valueText(key, value, names)
          )}
        </span>
      ))}
    </Chip>
  );
}

/** A typed filter that filters nothing, as the board has no such thing. */
export function MistakeChip({
  mistake,
  large = false,
  onEdit,
  onRemove,
}: {
  mistake: Mistake;
  large?: boolean;
  onEdit: () => void;
  onRemove: () => void;
}) {
  return (
    <Chip name={mistake.token} title="Not applied" wrong large={large} onEdit={onEdit} onRemove={onRemove}>
      <span className="underline decoration-wavy decoration-1 underline-offset-3">{mistake.token}</span>
    </Chip>
  );
}

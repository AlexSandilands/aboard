import type { ReviewSkillRef } from "@repo/contracts";
import { skillKey, type SkillOption } from "~/components/review/review.logic";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "~/components/ui/select";

/** A select over skills: the built-in one plus the board's and its machines' (`/api/skills`), by name. */
export function ReviewSkillSelect({
  options,
  value,
  onChange,
  ariaLabel,
  className = "sm:w-56",
}: {
  options: SkillOption[];
  value: ReviewSkillRef | null;
  onChange: (skill: ReviewSkillRef | null) => void;
  ariaLabel: string;
  /** The trigger's width classes; the default suits a row on its own page. */
  className?: string;
}) {
  return (
    <Select
      items={options.map((o) => ({ value: o.value, label: o.label }))}
      value={skillKey(value)}
      onValueChange={(key) => {
        const option = options.find((o) => o.value === key);
        if (option) onChange(option.skill);
      }}
    >
      <SelectTrigger size="sm" className={className} aria-label={ariaLabel}>
        <SelectValue />
      </SelectTrigger>
      <SelectPopup>
        {options.map((o) => (
          <SelectItem key={o.value} value={o.value}>
            <span className="truncate">{o.label}</span>
            {o.detail ? <span className="ms-2 shrink-0 text-xs text-muted-foreground">{o.detail}</span> : null}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

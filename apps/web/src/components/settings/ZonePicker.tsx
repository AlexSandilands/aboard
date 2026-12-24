import { CheckIcon, ChevronDownIcon } from "lucide-react";
import { useMemo, useState } from "react";
import { Button } from "~/components/ui/button";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
} from "~/components/ui/combobox";
import { cn } from "~/lib/utils";
import { SETTINGS_TEXT_WIDTH } from "./shell/settingsLayout";
import { filterZones, optionFor, zoneOptions, type ZoneOption } from "./timeZone.logic";

/** Picks the time zone the server's clock runs in. */
export function ZonePicker({ zone, onPick }: { zone: string | null; onPick: (zone: string) => void }) {
  const [query, setQuery] = useState("");
  const listed = useMemo(() => zoneOptions(), []);
  const current = useMemo(() => (zone === null ? null : optionFor(listed, zone)), [listed, zone]);
  const label = zone ?? "Not set";
  return (
    <Combobox
      items={listed}
      filteredItems={filterZones(listed, query)}
      filter={null}
      autoHighlight
      itemToStringLabel={(option: ZoneOption) => option.value}
      isItemEqualToValue={(a: ZoneOption, b: ZoneOption) => a.value === b.value}
      value={current}
      onOpenChange={(open) => {
        if (!open) setQuery("");
      }}
      onValueChange={(option: ZoneOption | null) => {
        if (option && option.value !== current?.value) onPick(option.value);
      }}
    >
      <ComboboxTrigger
        aria-label={`Time zone: ${label}`}
        render={<Button variant="outline" size="sm" />}
        className={cn("w-full min-w-0 justify-between", SETTINGS_TEXT_WIDTH)}
      >
        <span className="min-w-0 truncate">{label}</span>
        <ChevronDownIcon
          aria-hidden
          strokeWidth={1.75}
          className="-me-0.5 size-3.5 shrink-0 text-muted-foreground opacity-70"
        />
      </ComboboxTrigger>
      <ComboboxPopup align="end" className="w-[min(20rem,var(--available-width))]">
        <ComboboxSearchInput
          aria-label="Search time zones"
          placeholder="Search by city or region"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <ComboboxEmpty>No matching time zone.</ComboboxEmpty>
        <ComboboxList>
          {(option: ZoneOption) => (
            <ComboboxItem key={option.value} value={option} hideIndicator>
              <span className="min-w-0 flex-1 truncate">{option.value}</span>
              {option.value === current?.value ? <CheckIcon aria-hidden className="size-3.5 shrink-0" /> : null}
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxPopup>
    </Combobox>
  );
}

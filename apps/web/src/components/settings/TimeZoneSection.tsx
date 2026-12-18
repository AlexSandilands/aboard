import { type AppSettings, localTimeZone } from "@repo/contracts";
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
import { clockOf } from "~/lib/boardClock.logic";
import { cn } from "~/lib/utils";
import { useUpdateSettings } from "~/state/mutations";
import { SETTINGS_TEXT_WIDTH, SettingsRow, SettingsSection } from "./settingsLayout";
import { filterZones, optionFor, zoneOptions, type ZoneOption } from "./timeZone.logic";

/** Settings → Board → Time zone: the zone the server's clock runs in, for every board. */
export function TimeZoneSection({ settings }: { settings: AppSettings }) {
  const update = useUpdateSettings("Couldn't save the time zone");
  const zone = settings.timeZone;
  const browser = localTimeZone();
  const elsewhere = zone === null || clockOf(zone, browser).named !== null;
  const save = (timeZone: string) => update.mutate({ timeZone });
  return (
    <SettingsSection id="board.time-zone.settings" title="Time zone">
      <SettingsRow
        id="board.time-zone.zone"
        // The server's, which every board's schedules go by (code-web-astra F18).
        title="Time zone, for every board"
        description="The clock for schedules, recurring tasks, daily limits and Stats."
        info="It sets the clock of every board on this server: automations' schedules, Orchestrate's checks, recurring tasks, muted pop-ups, daily limits and the days in Stats. A machine's own quiet hours and caps go by its own clock. After a change, schedules carry on from that moment, and nothing runs a second time."
        status={
          elsewhere ? (
            <span className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
              <span>This browser is in {browser}</span>
              <span aria-hidden>·</span>
              <button
                type="button"
                className="cursor-pointer rounded-sm text-info-foreground underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
                onClick={() => save(browser)}
              >
                Use it
              </button>
            </span>
          ) : null
        }
        control={<ZonePicker zone={zone} onPick={save} />}
      />
    </SettingsSection>
  );
}

function ZonePicker({ zone, onPick }: { zone: string | null; onPick: (zone: string) => void }) {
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

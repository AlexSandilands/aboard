// A provider's or a skill's machines: every one of them, or with more than a glance takes in, those a search and a
// filter leave, scrolling by themselves so what is under them stays in reach.
import type { ReactNode } from "react";
import { FilterChip, MachineQuery } from "../cortex/MachineSearch";
import { CARDS_UP_TO } from "../cortex/machines.logic";
import { SettingsNote } from "../shell/settingsLayout";
import { countRows, type MachineRow, ROW_FILTERS, rowMatches, type RowSearch } from "./machineRows.logic";

const isMany = (rows: readonly MachineRow[]) => rows.length > CARDS_UP_TO;

/** The search and its filters, over the first list they are for; nothing for a few machines. */
export function MachineRowsTools({
  rows,
  search,
  onSearch,
}: {
  rows: readonly MachineRow[];
  search: RowSearch;
  onSearch: (search: RowSearch) => void;
}) {
  if (!isMany(rows)) return null;
  const count = countRows(rows);
  return (
    <div className="pb-2">
      <MachineQuery
        count={rows.length}
        query={search.query}
        onQuery={(query) => onSearch({ ...search, query })}
        className="px-3 sm:px-4"
      />
      <div role="group" aria-label="Show" className="flex flex-wrap items-center gap-1 px-2 sm:px-3">
        {ROW_FILTERS.map((f) => (
          <FilterChip
            key={f.id}
            {...f}
            count={count[f.id]}
            on={search.filter === f.id}
            onPick={() => onSearch({ ...search, filter: f.id })}
          />
        ))}
      </div>
    </div>
  );
}

/** The rows. `all` is every machine there is: whether it is many goes by those, not by the ones in this list. */
export function MachineRows<R extends MachineRow>({
  all,
  rows,
  search,
  children,
}: {
  all: readonly MachineRow[];
  rows: readonly R[];
  search: RowSearch;
  children: (row: R) => ReactNode;
}) {
  if (!isMany(all)) return rows.map(children);
  const shown = rows.filter((row) => rowMatches(row, search));
  if (shown.length === 0) return <SettingsNote>No machine matches.</SettingsNote>;
  return (
    <div className="relative max-h-112 overflow-y-auto overscroll-contain [&>*+*]:border-t [&>*+*]:border-border/60 [&>[data-slot=settings-row]]:rounded-none">
      {shown.map(children)}
    </div>
  );
}

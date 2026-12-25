// Search and filters, once there are more machines than a glance takes in. The list drops the rest; the map dims them, or
// drops them too.
import { FunnelIcon, SearchIcon } from "lucide-react";
import { cn } from "~/lib/utils";
import { countByFilter, FILTERS, type MachineFilter, type MachineView } from "./machines.logic";

/** What is searched for on the page. The map and the list share it. */
export interface MachineSearch {
  query: string;
  filter: MachineFilter;
  /** Takes the machines it leaves out off the map, instead of dimming them. */
  only: boolean;
}

/** A search box over a list of machines. */
export function MachineQuery({
  count,
  query,
  onQuery,
  onEnter,
  className,
}: {
  /** How many machines it searches. */
  count: number;
  query: string;
  onQuery: (query: string) => void;
  onEnter?: () => void;
  className?: string;
}) {
  return (
    <label className={cn("flex items-center gap-2.5", className)}>
      <SearchIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      <input
        type="search"
        aria-label="Search machines"
        placeholder={`Search ${count} machines`}
        autoComplete="off"
        spellCheck={false}
        className="h-10 min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground [&::-webkit-search-cancel-button]:hidden"
        value={query}
        onChange={(e) => onQuery(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && query.trim()) onEnter?.();
          if (e.key === "Escape" && query) {
            // Else it closes Settings.
            e.stopPropagation();
            e.preventDefault();
            onQuery("");
          }
        }}
      />
    </label>
  );
}

/** One filter over the machines, with how many it leaves. */
export function FilterChip({
  id,
  label,
  count,
  on,
  onPick,
}: {
  id: string;
  label: string;
  count: number;
  on: boolean;
  onPick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={onPick}
      className={cn(
        "inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring",
        on ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
      )}
    >
      {label}
      <span className={cn("tabular-nums", id === "attention" && count > 0 ? "text-warning-foreground" : "opacity-70")}>
        {count}
      </span>
    </button>
  );
}

interface SearchProps {
  machines: readonly MachineView[];
  search: MachineSearch;
  onSearch: (change: Partial<MachineSearch>) => void;
}

export const MachineSearchInput = ({
  machines,
  search,
  onSearch,
  onEnter,
  className,
}: SearchProps & { onEnter: () => void; className?: string }) => (
  <MachineQuery
    count={machines.length}
    query={search.query}
    onQuery={(query) => onSearch({ query })}
    onEnter={onEnter}
    className={className}
  />
);

/** `map` adds the funnel, which only means something there. */
export function MachineFilters({
  machines,
  search: { filter, only },
  onSearch,
  map = false,
  className,
}: SearchProps & { map?: boolean; className?: string }) {
  const count = countByFilter(machines);
  return (
    <div role="group" aria-label="Show" className={cn("flex flex-wrap items-center gap-1", className)}>
      {map ? (
        <button
          type="button"
          aria-pressed={only}
          aria-label="Show only matches"
          title={only ? "Only matches are on the map. Click to dim the rest instead" : "Show only matches on the map"}
          onClick={() => onSearch({ only: !only })}
          className={cn(
            "me-1 inline-flex size-6 cursor-pointer items-center justify-center rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring",
            only ? "bg-primary/18 text-primary" : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
          )}
        >
          <FunnelIcon aria-hidden className="size-3.5" fill={only ? "currentColor" : "none"} />
        </button>
      ) : null}
      {FILTERS.map((f) => (
        <FilterChip
          key={f.id}
          {...f}
          count={count[f.id]}
          on={filter === f.id}
          onPick={() => onSearch({ filter: f.id })}
        />
      ))}
    </div>
  );
}

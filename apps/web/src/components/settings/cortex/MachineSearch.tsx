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

interface SearchProps {
  machines: readonly MachineView[];
  search: MachineSearch;
  onSearch: (change: Partial<MachineSearch>) => void;
}

export function MachineSearchInput({
  machines,
  search,
  onSearch,
  onEnter,
  className,
}: SearchProps & { onEnter: () => void; className?: string }) {
  return (
    <label className={cn("flex items-center gap-2.5", className)}>
      <SearchIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      <input
        type="search"
        aria-label="Search machines"
        placeholder={`Search ${machines.length} machines`}
        autoComplete="off"
        spellCheck={false}
        className="h-10 min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground [&::-webkit-search-cancel-button]:hidden"
        value={search.query}
        onChange={(e) => onSearch({ query: e.currentTarget.value })}
        onKeyDown={(e) => {
          if (e.key === "Enter" && search.query.trim()) onEnter();
          if (e.key === "Escape" && search.query) {
            // Else it closes Settings.
            e.stopPropagation();
            e.preventDefault();
            onSearch({ query: "" });
          }
        }}
      />
    </label>
  );
}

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
        <button
          key={f.id}
          type="button"
          aria-pressed={filter === f.id}
          onClick={() => onSearch({ filter: f.id })}
          className={cn(
            "inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring",
            filter === f.id
              ? "bg-accent text-foreground"
              : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
          )}
        >
          {f.label}
          <span
            className={cn(
              "tabular-nums",
              f.id === "attention" && count.attention > 0 ? "text-warning-foreground" : "opacity-70",
            )}
          >
            {count[f.id]}
          </span>
        </button>
      ))}
    </div>
  );
}

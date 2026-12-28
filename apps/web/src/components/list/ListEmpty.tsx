import { ListFilterIcon, SearchIcon } from "lucide-react";
import { useBoardFilters, useResetFilters, useSetBoardFilters } from "~/components/board/boardNavigation";
import { Button } from "~/components/ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "~/components/ui/empty";
import { hasFiltersBesidesSearch } from "./list.logic";

/** An empty status. In a narrowed list with matches in other ones (`elsewhere`), it leads to them. */
export function NothingHere({ elsewhere = 0, onShowAll }: { elsewhere?: number; onShowAll?: () => void }) {
  return (
    <div className="flex flex-col items-center gap-3 p-10 text-center text-sm text-muted-foreground max-md:text-base">
      <p>Nothing here</p>
      {elsewhere > 0 && onShowAll ? (
        <Button variant="outline" size="sm" onClick={onShowAll}>
          Show {elsewhere} in other statuses
        </Button>
      ) : null}
    </div>
  );
}

/** What the list says when a search or the filters leave nothing: which of them did, and how to undo it. */
export function ListEmpty() {
  const filters = useBoardFilters();
  const setFilters = useSetBoardFilters();
  const reset = useResetFilters();
  const text = filters.text.trim();
  const filtered = hasFiltersBesidesSearch(filters);
  /** The filters go, the search stays: what it looks for may be among the tasks they hide. */
  const clear = async () => {
    await reset();
    if (text) await setFilters({ text: filters.text });
  };
  return (
    <Empty size="compact">
      <EmptyHeader>
        <EmptyMedia variant="icon">{text ? <SearchIcon /> : <ListFilterIcon />}</EmptyMedia>
        <EmptyTitle className="[overflow-wrap:anywhere]">
          {text ? `No tasks match “${text}”` : "No tasks match the filters"}
        </EmptyTitle>
        {text ? (
          <EmptyDescription>
            {filtered
              ? "Only tasks that pass the filters are searched."
              : "Search looks at titles, numbers, labels, tickets and epics."}
          </EmptyDescription>
        ) : null}
      </EmptyHeader>
      {filtered ? (
        <EmptyContent>
          <Button variant="outline" size="sm" onClick={() => void clear()}>
            Clear the filters
          </Button>
        </EmptyContent>
      ) : null}
    </Empty>
  );
}

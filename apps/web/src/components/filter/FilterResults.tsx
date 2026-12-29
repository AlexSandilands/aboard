import { searchWords } from "@repo/contracts";
import { FunnelIcon, SearchIcon } from "lucide-react";
import { useBoardFilters } from "~/components/board/boardNavigation";
import { Button } from "~/components/ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "~/components/ui/empty";
import { Spinner } from "~/components/ui/spinner";
import { useFilterPanel } from "~/state/ui";
import { FilterNote, MistakeNotes } from "./FilterNotes";
import { joinText, splitText, termId, termText } from "./filterTerms.logic";
import { useDescriptionSearch } from "./useDescriptionSearch";
import { useFilterField } from "./useFilterField";
import { useCountTasks } from "./useMatchCount";

/** Under the top bar while the field is closed: the typed filters that filter nothing. */
export function MistakesStrip() {
  const open = useFilterPanel((s) => s.open);
  const field = useFilterField();
  if (open || field.mistakes.length === 0) return null;
  return <MistakeNotes field={field} className="shrink-0 px-(--workspace-gutter-start) pb-2" />;
}

/**
 * Over the tasks while the server still looks in descriptions. An answer that comes at once never shows it, and with no
 * tasks `NoMatches` says it. Above the bar for the picked tasks.
 */
export function LookingInDescriptions() {
  if (!useDescriptionSearch().looking) return null;
  return (
    <div
      role="status"
      className="pointer-events-none absolute inset-x-0 bottom-4 z-30 flex group-has-[[data-looking]]/page:hidden group-has-[[data-picking]]/page:bottom-20 animate-in justify-center fade-in fill-mode-backwards delay-300"
    >
      <span className="flex items-center gap-2 rounded-full border bg-popover px-3 py-1 text-xs text-muted-foreground shadow-md">
        <Spinner size="xs" />
        Looking in descriptions too…
      </span>
    </div>
  );
}

interface WayOut {
  id: string;
  text: string;
  count: number;
  takeOff: () => void;
}

const tasksText = (count: number) => `${count} ${count === 1 ? "task" : "tasks"}`;

/** What the board and the list say when nothing passes the filters: which one to take off, and what that brings back. */
export function NoMatches() {
  const filters = useBoardFilters();
  const field = useFilterField();
  const count = useCountTasks();
  const { looking } = useDescriptionSearch();
  const { terms, names, mistakes, remove, type, reset } = field;
  const { words } = splitText(filters.text, names);
  const found: WayOut[] = terms.map((term) => ({
    id: termId(term),
    text: termText(term, names),
    count: count(
      terms.filter((other) => termId(other) !== termId(term)),
      filters.text,
    ),
    takeOff: () => remove(term),
  }));
  if (words)
    found.push({
      id: "words",
      text: `“${words}”`,
      count: count(terms, joinText("", mistakes)),
      takeOff: () => type(""),
    });
  // With one filter, taking it off is the same as Reset.
  const ways = found.length > 1 ? found.filter((way) => way.count > 0) : [];
  const unknown = searchWords(words).find((word) => /^-?[a-z]+:./.test(word));
  if (looking)
    return (
      <p role="status" data-looking className="p-10 text-center text-sm text-muted-foreground max-md:text-base">
        Nothing in the titles. Looking in descriptions…
      </p>
    );
  return (
    <Empty size="compact">
      <EmptyHeader>
        <EmptyMedia variant="icon">{words ? <SearchIcon /> : <FunnelIcon />}</EmptyMedia>
        <EmptyTitle className="[overflow-wrap:anywhere]">
          {words && terms.length === 0 ? `No tasks match “${words}”` : "No tasks match the filters"}
        </EmptyTitle>
        {ways.length > 0 ? (
          <EmptyDescription>Take one off:</EmptyDescription>
        ) : words && terms.length === 0 ? (
          <EmptyDescription>
            Search looks at titles, numbers, tickets, labels and descriptions, for tasks that have every word.
          </EmptyDescription>
        ) : null}
      </EmptyHeader>
      <EmptyContent>
        {unknown ? (
          <FilterNote>
            <b>{unknown.slice(0, unknown.indexOf(":") + 1)}</b> isn’t a filter, so it was searched for as words.
          </FilterNote>
        ) : null}
        {ways.length > 0 ? (
          <div className="flex w-full flex-col gap-1.5">
            {ways.map((way) => (
              <Button key={way.id} variant="outline" onClick={way.takeOff} className="w-full justify-between gap-4">
                <span className="min-w-0 truncate">{way.text}</span>
                <span className="shrink-0 text-xs font-normal text-muted-foreground tabular-nums">
                  {tasksText(way.count)} without it
                </span>
              </Button>
            ))}
          </div>
        ) : null}
        <Button variant={ways.length > 0 ? "ghost" : "outline"} size="sm" onClick={reset}>
          Reset filters
        </Button>
      </EmptyContent>
    </Empty>
  );
}

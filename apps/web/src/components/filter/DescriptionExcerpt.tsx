import { searchWords } from "@repo/contracts";
import { createContext, use } from "react";
import { useBoardFilters } from "~/components/board/boardNavigation";
import { Highlighted } from "~/components/list/TaskParts";
import { cn } from "~/lib/utils";
import { fromMatch } from "./descriptionSearch.logic";

/** What the search found by description, for the cards and rows below. */
export const DescriptionsContext = createContext<ReadonlyMap<string, string> | undefined>(undefined);

/**
 * Why a task is among the results when its card doesn't say what was searched for: that part of its description. `short`
 * is for a single line, which may have no room for what comes before the match.
 */
export function DescriptionExcerpt({
  taskId,
  className,
  short = false,
}: {
  taskId: string;
  className?: string;
  short?: boolean;
}) {
  const excerpt = use(DescriptionsContext)?.get(taskId);
  if (excerpt === undefined) return null;
  return <Excerpt text={excerpt} className={className} short={short} />;
}

function Excerpt({ text, className, short }: { text: string; className: string | undefined; short: boolean }) {
  const { text: search } = useBoardFilters();
  return (
    <span title={`In the description: ${text}`} className={cn("text-xs font-normal text-secondary-label", className)}>
      <span className="sr-only">In the description: </span>
      <Highlighted text={short ? fromMatch(text, searchWords(search)) : text} search={search} />
    </span>
  );
}

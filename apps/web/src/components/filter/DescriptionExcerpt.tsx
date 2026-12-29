import { createContext, use } from "react";
import { useBoardFilters } from "~/components/board/boardNavigation";
import { Highlighted } from "~/components/list/TaskParts";
import { cn } from "~/lib/utils";

/** What the search found by description, for the cards and rows below. */
export const DescriptionsContext = createContext<ReadonlyMap<string, string> | undefined>(undefined);

/** Why a task is among the results when its card doesn't say what was searched for: that part of its description. */
export function DescriptionExcerpt({ taskId, className }: { taskId: string; className?: string }) {
  const excerpt = use(DescriptionsContext)?.get(taskId);
  if (excerpt === undefined) return null;
  return <Excerpt text={excerpt} className={className} />;
}

function Excerpt({ text, className }: { text: string; className: string | undefined }) {
  const { text: search } = useBoardFilters();
  return (
    <span title={`In the description: ${text}`} className={cn("text-xs font-normal text-secondary-label", className)}>
      <span className="sr-only">In the description: </span>
      <Highlighted text={text} search={search} />
    </span>
  );
}

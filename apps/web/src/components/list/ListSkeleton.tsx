import { Skeleton } from "~/components/ui/skeleton";
import { useIsMobile } from "~/hooks/useMediaQuery";

const ROWS = ["w-2/5", "w-1/3", "w-1/2", "w-1/4", "w-2/5", "w-1/3"];

/** Stands in for the list while its tasks, or its script, are on their way. */
export function ListSkeleton() {
  const phone = useIsMobile();
  return (
    <div aria-busy className="min-h-0 flex-1 overflow-hidden">
      <div className="flex h-11 items-center gap-6 border-b border-border/65 px-5">
        {["w-8", "w-16", "w-16", "w-20", "w-14"].map((width, index) => (
          // oxlint-disable-next-line react/no-array-index-key -- a fixed row of bars
          <Skeleton key={index} className={`h-3 ${width}`} />
        ))}
      </div>
      {phone ? (
        <div className="flex flex-col gap-3 p-3">
          {ROWS.slice(0, 4).map((width, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- a fixed column of cards
            <Skeleton key={index} shape="card" className="h-28 w-full" />
          ))}
        </div>
      ) : (
        ROWS.map((width, index) => (
          // oxlint-disable-next-line react/no-array-index-key -- a fixed column of rows
          <div key={index} className="flex h-11.5 items-center gap-8 border-b border-border/40 px-5">
            <Skeleton shape="pill" className="size-4 shrink-0" />
            <Skeleton className={`h-3 ${width}`} />
          </div>
        ))
      )}
    </div>
  );
}

import { Button } from "~/components/ui/button";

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

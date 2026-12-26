import { CircleAlertIcon } from "lucide-react";
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import type { useAdding } from "./useAdding";

/** The rows of `useAdding`: a spinner while one is saved, and Try again and Remove once it was refused. */
export function AddingRows({ adding, className }: { adding: ReturnType<typeof useAdding>; className: string }) {
  return adding.rows.map((row) => (
    <div key={row.key} className={className}>
      <span className="flex w-6 shrink-0 justify-center">
        {row.refused ? (
          <CircleAlertIcon aria-label="Not added" className="size-3.5 text-destructive-foreground" />
        ) : (
          <Spinner size="sm" aria-label="Adding" />
        )}
      </span>
      <span className="min-w-0 flex-1 truncate" title={row.title}>
        {row.title}
      </span>
      {row.refused ? (
        <>
          <Button size="xs" variant="outline" onClick={() => adding.retry(row)}>
            Try again
          </Button>
          <Button size="xs" variant="ghost-muted" onClick={() => adding.remove(row.key)}>
            Remove
          </Button>
        </>
      ) : null}
    </div>
  ));
}

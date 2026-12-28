import { LayoutGridIcon, RefreshCwIcon } from "lucide-react";
import { Button } from "~/components/ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "~/components/ui/empty";
import { useReadOnly } from "~/state/connection";
import { usePalette } from "~/state/ui";

// What stands in for the tasks, on the board and in the list alike.

export function NoProjects() {
  const readOnly = useReadOnly();
  return (
    <Empty>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <LayoutGridIcon />
        </EmptyMedia>
        <EmptyTitle>No projects yet</EmptyTitle>
        <EmptyDescription>Add a project to start tracking tasks.</EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button
          size="sm"
          disabled={readOnly}
          onClick={() => usePalette.getState().openPalette({ kind: "add-project" })}
        >
          Add a project
        </Button>
      </EmptyContent>
    </Empty>
  );
}

export function BoardLoadError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <Empty>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <LayoutGridIcon />
        </EmptyMedia>
        <EmptyTitle>Couldn't load the board</EmptyTitle>
        <EmptyDescription>{message}</EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button variant="outline" size="sm" onClick={onRetry}>
          <RefreshCwIcon />
          Retry
        </Button>
      </EmptyContent>
    </Empty>
  );
}

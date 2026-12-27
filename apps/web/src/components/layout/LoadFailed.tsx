import { RefreshCwIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "~/components/ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "~/components/ui/empty";

/** In place of something whose script couldn't be loaded. The page isn't reloaded for it: it may hold unsaved text. */
export function LoadFailed({
  title,
  retrying,
  onRetry,
  children,
}: {
  title: string;
  retrying?: boolean;
  onRetry: () => void;
  /** Another way on, beside Try again. */
  children?: ReactNode;
}) {
  return (
    <Empty>
      <EmptyHeader>
        <EmptyTitle>{title}</EmptyTitle>
        <EmptyDescription>If it keeps failing, reload the page.</EmptyDescription>
      </EmptyHeader>
      <EmptyContent className="flex-row justify-center">
        <Button variant="outline" size="sm" busy={retrying} onClick={onRetry}>
          <RefreshCwIcon />
          Try again
        </Button>
        {children}
      </EmptyContent>
    </Empty>
  );
}

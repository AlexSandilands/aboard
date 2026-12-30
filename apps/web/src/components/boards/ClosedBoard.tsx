import { BRAND, type BoardList } from "@repo/contracts";
import { CircleAlertIcon, RefreshCwIcon } from "lucide-react";
import { Button } from "~/components/ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "~/components/ui/empty";
import { useRestoreBoard } from "~/state/boards";
import { BoardDot } from "./BoardDot";

/**
 * In place of a board that can't be shown: it was deleted, or couldn't be opened. The server still lists the others, and
 * this page goes on asking, so it opens by itself once the board does.
 */
export function ClosedBoard({ list }: { list: BoardList }) {
  const retry = useRestoreBoard();
  const board = list.boards.find(({ id }) => id === list.current);
  const others = list.boards.filter(({ id, error }) => id !== list.current && error === null);
  return (
    <main className="flex h-dvh flex-col overflow-y-auto pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]">
      {/* The desktop app's window is moved by its top. */}
      <div className="drag-region h-[var(--workspace-topbar-height)] shrink-0" />
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <CircleAlertIcon />
          </EmptyMedia>
          <EmptyTitle>{board ? `${board.name} couldn't be opened` : "This board isn't here"}</EmptyTitle>
          <EmptyDescription className="break-words">
            {board?.error ?? "It was renamed or deleted, or the address is wrong."}
          </EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          {board?.state === "failed" && list.canManage ? (
            <Button size="sm" variant="outline" busy={retry.isPending} onClick={() => retry.mutate(board.id)}>
              <RefreshCwIcon />
              {retry.isPending ? "Trying…" : "Try again"}
            </Button>
          ) : null}
          {others.length > 0 ? (
            <nav aria-label="Other boards" className="flex w-full flex-col gap-1.5">
              <p className="text-xs text-muted-foreground">Your other boards</p>
              {others.map((other) => (
                <Button
                  key={other.id}
                  size="sm"
                  variant="ghost"
                  className="justify-start"
                  render={<a href={other.path} aria-label={`Open ${other.name}`} />}
                >
                  <BoardDot color={other.color} />
                  <span className="min-w-0 truncate">{other.name}</span>
                  {other.state === "archived" ? (
                    <span className="ms-auto text-xs font-normal text-muted-foreground">Archived</span>
                  ) : null}
                </Button>
              ))}
            </nav>
          ) : (
            <p className="text-xs text-muted-foreground">{BRAND.name} has no other board that can be opened.</p>
          )}
        </EmptyContent>
      </Empty>
    </main>
  );
}

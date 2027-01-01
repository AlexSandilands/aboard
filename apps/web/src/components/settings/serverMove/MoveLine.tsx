// Where a move of the whole server stands, as a line over the map and the list of the Cortex page, and the window that
// follows it (docs/features/server-moves.md#from-the-owners-side).
import {
  moveHeadline,
  runnerLine,
  verifyProblems,
  type ArrivedServerView,
  type CurrentServerMove,
  type ServerMoveView,
} from "@repo/contracts";
import { CopyIcon, ExternalLinkIcon, MoveRightIcon, Undo2Icon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Spinner } from "~/components/ui/spinner";
import { openHref } from "~/lib/t3Links";
import { cn } from "~/lib/utils";
import { useBoards } from "~/state/boards";
import {
  useCurrentServerMove,
  useDeleteOldServer,
  useDismissServerMove,
  useServerMoveAction,
  useStartServerMove,
} from "~/state/serverMoves";
import { PageLine } from "../cortex/PageLine";
import { Callout, Hint } from "../fleet/parts";
import { copy, Refusals } from "./moveParts";
import { dayOf, moveActions, moveFraction } from "./serverMove.logic";
import type { SettingId } from "~/components/settings/shell/settingsIndex.logic";

/** The move the page follows: whether its window is open, and the address its owner allows it at while it waits. */
export interface FollowedMove {
  open: boolean;
  allowUrl: string | null;
}

/** The line about a move: one under way or just over, one that brought the server here, or the one it left by. */
export function useMoveLine(followed: FollowedMove, onFollow: (next: FollowedMove) => void): ReactNode {
  const owner = useBoards().data?.canManage === true;
  const { move, arrived, movedTo } = useCurrentServerMove(owner).data ?? {};
  if (!owner) return null;
  if (move) {
    return (
      <MoveUnderWay
        move={move}
        open={followed.open}
        allowUrl={followed.allowUrl}
        onOpen={(open) => onFollow({ ...followed, open })}
      />
    );
  }
  if (movedTo) return <MovedAway movedTo={movedTo} />;
  if (arrived && (arrived.canMoveBack || arrived.canDeleteOld))
    return <Arrived arrived={arrived} onStarted={(allowUrl) => onFollow({ open: true, allowUrl })} />;
  return null;
}

function MoveUnderWay({
  move,
  open,
  allowUrl,
  onOpen,
}: {
  move: ServerMoveView;
  open: boolean;
  allowUrl: string | null;
  onOpen: (open: boolean) => void;
}) {
  const { title, line } = moveHeadline(move);
  const fraction = moveFraction(move);
  const asks = move.stage === "verifying" ? "Check and finish…" : move.stage === "on-hold" ? "See why…" : null;
  return (
    // The way back from allowing it on the new host links to `server.moves`.
    <div id={"server.moves" satisfies SettingId} className="scroll-mt-4">
      <PageLine
        id="server.moves.progress"
        role="status"
        icon={<MoveRightIcon />}
        title={title}
        line={line}
        action={
          <Button size="sm" variant={asks ? "default" : "outline"} onClick={() => onOpen(true)}>
            {asks ?? "Show…"}
          </Button>
        }
      >
        {fraction !== null ? <Copied fraction={fraction} className="h-1" /> : null}
      </PageLine>
      {open ? <MoveWindow move={move} allowUrl={allowUrl} onClose={() => onOpen(false)} /> : null}
    </div>
  );
}

const Copied = ({ fraction, className }: { fraction: number; className: string }) => (
  <div
    role="progressbar"
    aria-label="Copied"
    aria-valuemin={0}
    aria-valuemax={100}
    aria-valuenow={Math.round(fraction * 100)}
    className={cn("overflow-hidden rounded-full bg-muted", className)}
  >
    <div
      className="h-full rounded-full bg-primary transition-[width] motion-reduce:transition-none"
      style={{ width: `${fraction * 100}%` }}
    />
  </div>
);

function Runners({ move }: { move: ServerMoveView }) {
  if (move.runners.length === 0) return null;
  return (
    <div className="flex flex-col gap-1">
      <span className="text-xs font-medium text-foreground/80">Machines</span>
      <ul className="flex flex-col gap-0.5 text-xs">
        {move.runners.map((runner) => (
          <li key={runner.id} className="flex flex-wrap items-baseline gap-x-1.5">
            <span
              aria-hidden
              className={cn(
                "inline-block size-2 shrink-0 rounded-full",
                runner.connected ? "bg-success" : runner.state === "moved" ? "bg-warning" : "bg-destructive",
              )}
            />
            <span className="font-medium">{runner.name}</span>
            <span className="text-muted-foreground">{runnerLine(runner)}</span>
          </li>
        ))}
      </ul>
      {move.connectCommand && move.runners.some((r) => !r.connected) ? (
        <div className="flex flex-col gap-1">
          <Hint>A machine that didn&apos;t follow joins the new host with this, run on it:</Hint>
          <div className="flex items-center gap-1.5">
            <code className="min-w-0 flex-1 truncate rounded bg-muted px-2 py-1 font-mono text-xs">
              {move.connectCommand}
            </code>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label="Copy the command"
              onClick={() => copy(move.connectCommand!)}
            >
              <CopyIcon />
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** Everything about a move, with what its owner can do now. */
function MoveWindow({
  move,
  allowUrl,
  onClose,
}: {
  move: ServerMoveView;
  allowUrl: string | null;
  onClose: () => void;
}) {
  const retry = useServerMoveAction("retry");
  const cancel = useServerMoveAction("cancel");
  const finish = useServerMoveAction("finish");
  const rollback = useServerMoveAction("rollback");
  const dismiss = useDismissServerMove();
  const can = moveActions(move);
  const fraction = moveFraction(move);
  const error = retry.error ?? cancel.error ?? finish.error ?? rollback.error ?? dismiss.error;
  const busy = !can.finish && !can.dismiss && move.stage !== "done" && move.stage !== "allowing";
  const problems = move.stage === "verifying" ? verifyProblems(move) : [];
  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle className="pr-6">{moveHeadline(move).title}</DialogTitle>
          <DialogDescription>
            <span role="status" className="flex items-center gap-1.5">
              {busy && move.stage !== "waiting" && move.stage !== "on-hold" ? (
                <Spinner className="size-3 shrink-0" />
              ) : null}
              {moveHeadline(move).line}
            </span>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="flex flex-col gap-3 text-sm empty:hidden">
          {fraction !== null ? <Copied fraction={fraction} className="h-1.5" /> : null}
          {move.error && move.stage !== "done" ? (
            <Callout tone={move.stage === "waiting" ? "warning" : "error"}>
              <p className="break-words">{move.error}</p>
              {move.stage === "failed" ? <p className="text-xs">Fix what it says and move it again.</p> : null}
            </Callout>
          ) : null}
          <Refusals refusals={move.refusals} tone={move.stage === "on-hold" ? "warning" : "error"} />
          {move.stage === "on-hold" ? (
            <Hint>
              Once it has ended, try again: only what is new since is copied. The new host keeps the images for a day.
            </Hint>
          ) : null}
          {move.stage === "allowing" ? (
            <Hint>
              Say yes on the new Cortex, signed in as its owner, within ten minutes. Your browser comes back here and
              the copy starts.
            </Hint>
          ) : null}
          {move.setupLink &&
          !move.ownerSignedIn &&
          !["done", "rolled-back", "failed", "cancelled"].includes(move.stage) ? (
            <Callout tone="warning">
              <p>
                Your passkeys here don&apos;t work at {move.address ?? "the new address"}. Add one there with this link:
                it works once, for 30 minutes.
              </p>
              <div className="flex flex-wrap gap-2">
                <Button size="xs" onClick={() => openHref(move.setupLink!)}>
                  Add a passkey there <ExternalLinkIcon />
                </Button>
                <Button size="xs" variant="outline" onClick={() => copy(move.setupLink!)}>
                  <CopyIcon /> Copy link
                </Button>
              </div>
            </Callout>
          ) : null}
          {move.stage === "verifying" ? (
            <>
              <p>
                The server runs at{" "}
                <a
                  className="font-medium break-all underline"
                  href={move.address ?? "#"}
                  target="_blank"
                  rel="noreferrer"
                >
                  {move.address}
                </a>
                . Open it, sign in, and check your boards are there.
              </p>
              <Runners move={move} />
              {problems.length > 0 ? (
                <Callout tone="warning">
                  {problems.map((p) => (
                    <p key={p}>{p}</p>
                  ))}
                </Callout>
              ) : null}
              <Hint>
                Roll back turns this server on again and sends your machines back to it. Changes made on the new host
                are lost.
              </Hint>
            </>
          ) : null}
          {move.stage === "done" ? (
            <Callout tone="success">
              <p>
                The server is at{" "}
                <a
                  className="font-medium break-all underline"
                  href={move.address ?? "#"}
                  target="_blank"
                  rel="noreferrer"
                >
                  {move.address}
                </a>{" "}
                now.
              </p>
              {move.keptUntil ? (
                <p className="text-xs">
                  This copy stays here, archived and read-only, until {dayOf(move.keptUntil)}. Until then, Move back is
                  in the new host&apos;s settings.
                </p>
              ) : null}
            </Callout>
          ) : null}
          {move.stage === "rolled-back" ? (
            <Callout tone="success">
              <p>The new host is read-only, and your devices, apps and passkeys from here no longer open it.</p>
            </Callout>
          ) : null}
          {move.stage === "done" ? <Runners move={move} /> : null}
          {error ? (
            <p role="alert" className="font-medium text-destructive-foreground">
              {error.message}
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter className="empty:hidden">
          {move.stage === "allowing" && allowUrl ? (
            <Button size="sm" onClick={() => openHref(allowUrl)}>
              Open it <ExternalLinkIcon />
            </Button>
          ) : null}
          {can.retry ? (
            <Button
              size="sm"
              variant={move.stage === "on-hold" ? "default" : "outline"}
              busy={retry.isPending}
              onClick={() => retry.mutate(move.id)}
            >
              {move.stage === "on-hold" ? "Try again" : "Try again now"}
            </Button>
          ) : null}
          {can.cancel ? (
            <Button size="sm" variant="outline" disabled={cancel.isPending} onClick={() => cancel.mutate(move.id)}>
              {cancel.isPending ? "Cancelling…" : move.stage === "rolling-back" ? "Stop and run here" : "Cancel move"}
            </Button>
          ) : null}
          {can.rollback ? (
            <Button
              size="sm"
              variant="outline"
              disabled={finish.isPending || rollback.isPending}
              onClick={() => rollback.mutate(move.id)}
            >
              <Undo2Icon /> {rollback.isPending ? "Rolling back…" : "Roll back"}
            </Button>
          ) : null}
          {can.finish ? (
            <Button size="sm" disabled={finish.isPending || rollback.isPending} onClick={() => finish.mutate(move.id)}>
              {finish.isPending ? "Finishing…" : "Finish the move"}
            </Button>
          ) : null}
          {can.dismiss ? (
            <Button
              size="sm"
              variant="outline"
              busy={dismiss.isPending}
              onClick={() => dismiss.mutate(move.id, { onSuccess: onClose })}
            >
              Dismiss
            </Button>
          ) : null}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/** On the host the server moved to: Move back within the week, then deleting the copy it left. */
function Arrived({ arrived, onStarted }: { arrived: ArrivedServerView; onStarted: (allowUrl: string | null) => void }) {
  const start = useStartServerMove();
  const deleteOld = useDeleteOldServer();
  const [asking, setAsking] = useState(false);
  const from = arrived.machine ?? arrived.from;
  const error = start.error ?? deleteOld.error;
  return (
    <>
      <PageLine
        id="server.moves.arrived"
        icon={<MoveRightIcon />}
        title={`Moved here from ${from}`}
        line={
          arrived.canMoveBack
            ? `The copy it left stays there, archived, until ${dayOf(arrived.keptUntil)}. Until then you can move back.`
            : `Its week ended ${dayOf(arrived.keptUntil)}.`
        }
        action={
          arrived.canMoveBack ? (
            <Button size="sm" variant="outline" busy={start.isPending} onClick={() => setAsking(true)}>
              <Undo2Icon /> Move back…
            </Button>
          ) : (
            <Button
              size="sm"
              variant="outline"
              disabled={deleteOld.isPending}
              onClick={() => deleteOld.mutate(arrived.moveId)}
            >
              {deleteOld.isPending ? "Deleting…" : "Delete the old copy"}
            </Button>
          )
        }
      >
        {error && !asking ? (
          <p role="alert" className="text-xs break-words text-destructive-foreground">
            {error.message}
          </p>
        ) : null}
      </PageLine>
      {asking ? (
        <Dialog open onOpenChange={(next) => !next && !start.isPending && setAsking(false)}>
          <DialogPopup className="max-w-md">
            <DialogHeader>
              <DialogTitle className="pr-6">Move back to {from}?</DialogTitle>
              <DialogDescription>
                The server, with everything that changed here since, is copied back over the copy it left there. This
                host is archived and stays a week, like the first move.
              </DialogDescription>
            </DialogHeader>
            {start.error ? (
              <DialogPanel>
                <p role="alert" className="text-sm break-words text-destructive-foreground">
                  {start.error.message}
                </p>
              </DialogPanel>
            ) : null}
            <DialogFooter>
              <Button size="sm" variant="outline" disabled={start.isPending} onClick={() => setAsking(false)}>
                Cancel
              </Button>
              <Button
                size="sm"
                disabled={start.isPending}
                onClick={() =>
                  start.mutate(
                    { target: { kind: "back" } },
                    {
                      onSuccess: ({ allowUrl }) => {
                        setAsking(false);
                        onStarted(allowUrl);
                      },
                    },
                  )
                }
              >
                {start.isPending ? "Starting…" : "Move back"}
              </Button>
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      ) : null}
    </>
  );
}

const MovedAway = ({ movedTo }: { movedTo: NonNullable<CurrentServerMove["movedTo"]> }) => (
  <PageLine
    id="server.moves.moved-away"
    icon={<MoveRightIcon />}
    title={`This server moved to ${movedTo.address}`}
    line={`It stays here, archived and read-only, until ${dayOf(movedTo.until)}. Move back is on the new host.`}
    action={
      <Button size="sm" variant="outline" onClick={() => openHref(movedTo.address)}>
        Open it <ExternalLinkIcon />
      </Button>
    }
  />
);

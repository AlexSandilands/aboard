import { BotIcon } from "lucide-react";
import type { ReactNode } from "react";
import type { ActivityLink } from "~/components/board/cardLinks.logic";
import { CardRun } from "~/components/board/CardRun";
import { SailIcon } from "~/components/sail/SailIcon";
import { HarnessIcon, StatusMark, T3Icon } from "./SessionParts";
import type { StatusLook } from "./statusLook.logic";

/**
 * The one mark of something at work on a card or an epic's header: a ring that turns round the icon of what works, in the theme's
 * colour for an agent and in Sail's blue for Sail. What it is on has the words for a screen reader. `still` is for a run of Sail's that isn't going.
 */
export function WorkingTile({
  by = "agent",
  still = false,
  title,
  children,
}: {
  by?: "agent" | "sail";
  still?: boolean;
  title?: string;
  children: ReactNode;
}) {
  return (
    <span aria-hidden className="working-tile" data-by={by} data-still={still || undefined} title={title}>
      {children}
      {still ? null : <span className="working-tile-ring" />}
    </span>
  );
}

/** A badge's icon with its status: a ring turns round the icon while an agent is at work, else the status dot is beside it. */
export function IconWithStatus({ look, children }: { look: Pick<StatusLook, "dotClass"> | null; children: ReactNode }) {
  if (look?.dotClass === null) return <WorkingTile>{children}</WorkingTile>;
  return (
    <>
      {children}
      {look ? <StatusMark look={look} /> : null}
    </>
  );
}

/** Which agent works, where no badge says it: its own icon, or a robot for one of several. The card's label has the words. */
export function WorkingMark({ by }: { by: ActivityLink | "sail" | "agent" }) {
  if (by === "sail") {
    return (
      <WorkingTile by="sail" title="Sail working">
        <SailIcon aria-hidden />
      </WorkingTile>
    );
  }
  return (
    <WorkingTile title="Agent working">
      {by === "agent" ? (
        <BotIcon aria-hidden />
      ) : by.kind === "t3_thread" ? (
        <T3Icon />
      ) : (
        <HarnessIcon harness={by.ref.harness} />
      )}
    </WorkingTile>
  );
}

/** Sail's badge: its tile, and a word beside it, which on a full one-line card goes (`wordGoes`). */
export function SailTile({ state, wordGoes = false }: { state: "working" | "queued" | "away"; wordGoes?: boolean }) {
  const word = state === "queued" ? "Queued" : "Sail";
  return (
    <span className="inline-flex min-w-0 items-center gap-1 text-2xs font-medium text-info-foreground">
      <WorkingTile by="sail" still={state !== "working"}>
        <SailIcon aria-hidden />
      </WorkingTile>
      {wordGoes ? (
        <CardRun>
          <span>{word}</span>
        </CardRun>
      ) : (
        word
      )}
    </span>
  );
}

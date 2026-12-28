import type { TaskSummary } from "@repo/contracts";
import { useEffect, useEffectEvent, useRef } from "react";
import { revealHiddenMessage } from "~/components/board/reveal.logic";
import { revealCard } from "~/components/board/revealCard";
import { toastManager } from "~/components/ui/toast";
import { afterSlides } from "~/lib/slide";
import { useBoard } from "~/state/queries";
import { useReveal } from "~/state/ui";
import { listRevealStep, placeInList, type ListGroups, type ListPlace } from "./list.logic";

/**
 * Brings a task opened from outside the list (search, a link, a notification), or jumped to, into view: turns to the
 * tab, section or page it is in, then scrolls to it and flashes it. What the board does with the same requests is in
 * `Board.tsx`.
 */
export function useListReveal({
  groups,
  others,
  showing,
  turnTo,
  scroller,
  covered,
}: {
  groups: ListGroups;
  others: ReadonlyArray<TaskSummary>;
  /** Whether the tasks of a place are on screen now. */
  showing: (place: ListPlace) => boolean;
  turnTo: (place: ListPlace) => void;
  /** The box to scroll, once the task's status is showing. */
  scroller: () => HTMLElement | null;
  /** How much of its top is under what sticks there. */
  covered: number;
}) {
  const request = useReveal((s) => s.request);
  const board = useBoard().data;
  // The request the list turned for already.
  const turnedFor = useRef<number | null>(null);
  const advance = useEffectEvent(() => {
    if (!request) return;
    const find = () => scroller()?.querySelector(`[data-task-card="${CSS.escape(request.taskId)}"]`) ?? null;
    const step = listRevealStep({
      age: Date.now() - request.at,
      place: placeInList(groups, others, request.taskId),
      showing,
      turned: turnedFor.current === request.nonce,
      drawn: () => find() !== null,
    });
    switch (step.kind) {
      case "wait":
        return;
      case "drop": {
        useReveal.getState().consumeReveal(request.nonce);
        // Only a jump the user asked for explains itself; opening a task from elsewhere stays quiet.
        if (!request.explicit || step.reason !== "hidden") return;
        const task = board?.tasks.find((t) => t.id === request.taskId);
        toastManager.add({
          type: "info",
          title: "Can't jump to the task",
          description:
            task?.kind === "epic"
              ? "An epic has no row of its own in the list. Its tasks do."
              : revealHiddenMessage(task?.number),
        });
        return;
      }
      case "turn":
        turnedFor.current = request.nonce;
        turnTo(step.place);
        return;
      case "scroll":
        // Once the panel is in place: until then the list gets narrower.
        return afterSlides(() => {
          useReveal.getState().consumeReveal(request.nonce);
          const [box, row] = [scroller(), find()];
          if (box && row) revealCard(box, covered, row);
        });
    }
  });
  // After every render: what the step waits for is a row that a render draws.
  useEffect(() => advance());
}

import { pinnedLaneMaxVh } from "~/state/boardView.logic";
import { useBoardView } from "~/state/ui";
import { laneScrollTop } from "./reveal.logic";
import { USER_INPUT, whenScrollSettled } from "./revealCard";

/** How long a jump waits for the lane, and how long it then holds it while the lanes around it are still laid out. */
const LANE_WAIT_MS = 1000;
const LANE_SETTLE_MS = 300;
/** How often a smooth jump aims again once it has landed: the pinned priority lane folds up on the way. */
const CORRECTIONS = 2;

/** Ends the jump still aiming, if any, so a newer one never fights it over the scroll. */
let endJump: (() => void) | null = null;

/** Scrolls the board so the lane starts where it can be seen. False when it already does. */
function aim(lane: HTMLElement, behavior: ScrollBehavior): boolean {
  const scroller = lane.closest<HTMLElement>("[data-board-scroll]");
  if (!scroller) return false;
  const boxTop = scroller.getBoundingClientRect().top;
  const pinned = scroller.querySelector("[data-pinned]");
  const top = laneScrollTop({
    laneTop: lane.getBoundingClientRect().top,
    // The lane's own scroll margin is the room the column header takes.
    headerBottom: boxTop + Number.parseFloat(getComputedStyle(lane).scrollMarginTop),
    pinnedBottom: pinned?.getBoundingClientRect().bottom ?? null,
    pinnedMaxHeight: (window.innerHeight * pinnedLaneMaxVh(useBoardView.getState().pinnedLaneHeight)) / 100,
    scrollTop: scroller.scrollTop,
    maxScrollTop: scroller.scrollHeight - scroller.clientHeight,
  });
  if (top === null) return false;
  scroller.scrollTo({ top, behavior });
  return true;
}

/**
 * Scrolls the board to a project's lane (lanes carry `id="lane-<projectId>"`), below the column header and the pinned
 * priority lane: smoothly, or at once when the board is only just drawing it (`joining`), as lanes still being laid out
 * would leave a smooth scroll short of it. The user's own input or a newer jump ends it. False when there is no such
 * lane after all, as the filters can leave it out.
 */
export function jumpToLane(projectId: string, joining: boolean): Promise<boolean> {
  endJump?.();
  const find = () => document.getElementById(`lane-${projectId}`);
  return new Promise((resolve) => {
    let ended = false;
    const finish = (found: boolean) => {
      if (ended) return;
      ended = true;
      for (const type of USER_INPUT) window.removeEventListener(type, end, true);
      if (endJump === end) endJump = null;
      resolve(found);
    };
    const end = () => finish(true);
    endJump = end;
    for (const type of USER_INPUT) window.addEventListener(type, end, { capture: true, passive: true });

    const smoothly = (corrections: number) => {
      const lane = find();
      const scroller = lane?.closest<HTMLElement>("[data-board-scroll]");
      if (ended || !lane || !scroller || !aim(lane, "smooth") || corrections === 0) end();
      else whenScrollSettled(scroller, () => smoothly(corrections - 1));
    };
    if (!joining && find()) {
      smoothly(CORRECTIONS);
      return;
    }

    const started = performance.now();
    let foundAt: number | null = null;
    const look = () => {
      if (ended) return;
      const now = performance.now();
      const lane = find();
      if (lane) {
        aim(lane, "instant");
        foundAt ??= now;
      }
      if (foundAt !== null ? now - foundAt > LANE_SETTLE_MS : now - started > LANE_WAIT_MS) finish(foundAt !== null);
      else requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  });
}

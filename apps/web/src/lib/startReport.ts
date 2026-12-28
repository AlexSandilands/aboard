import { BOARDS_PATH } from "@repo/contracts";
import { desktopBridge } from "./desktopBridge";

/** How long after the cards the report goes: the list of boards can arrive after them. */
const REPORT_AFTER_MS = 2000;

let reported = false;

/**
 * Tells the desktop app when this page reached each stage of its start, for its `start.log`. Called as the board first
 * renders with its tasks; only the first call counts.
 */
export function reportStart(): void {
  const bridge = desktopBridge();
  if (reported || !bridge?.reportStart) return;
  reported = true;
  const shown = (cards: number) =>
    setTimeout(() => {
      const [page] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
      bridge.reportStart?.({
        page: epoch(page?.domContentLoadedEventEnd),
        boards: epoch(arrivedAt(BOARDS_PATH)),
        tasks: epoch(arrivedAt("/api/board")),
        cards: epoch(cards),
      });
    }, REPORT_AFTER_MS);
  // A hidden page draws nothing, so it has no frame to wait for.
  if (document.hidden) shown(performance.now());
  // The timeout runs once the frame after this render is out.
  else requestAnimationFrame(() => setTimeout(() => shown(performance.now())));
}

/** When the first answer to a request for `path`, on whichever board, was all here. */
function arrivedAt(path: string): number | undefined {
  const requests = performance.getEntriesByType("resource") as PerformanceResourceTiming[];
  return requests.find(({ name }) => new URL(name).pathname.endsWith(path))?.responseEnd;
}

const epoch = (sincePageStart: number | undefined): number | null =>
  sincePageStart ? performance.timeOrigin + sincePageStart : null;

import { useSyncExternalStore } from "react";
import { localToday } from "~/components/task/dueDate.logic";
import { formatElapsedDurationLabel } from "~/lib/timestampFormat";
import { createClock } from "./clock.logic";
import { onPageVisibility, pageHidden } from "~/state/hiddenPage";

/**
 * One clock for what is on every card and row, where a timer each (`useNow`) would be hundreds. A component reads the
 * text it shows, not the time, so a tick draws only the ones whose text has changed.
 */
const clock = createClock({ everyMs: 10_000, hidden: pageHidden, onVisibility: onPageVisibility });

/** How long ago an ISO instant was ("5m"), kept up to date. */
export const useElapsedLabel = (isoDate: string): string =>
  useSyncExternalStore(clock.subscribe, () => formatElapsedDurationLabel(isoDate, clock.now()));

/** The viewer's date (`YYYY-MM-DD`), which changes at midnight. */
export const useToday = (): string => useSyncExternalStore(clock.subscribe, () => localToday(new Date(clock.now())));

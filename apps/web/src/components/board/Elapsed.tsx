import { useElapsedLabel } from "~/hooks/useClock";

/** How long ago something was, kept up to date. A component of its own, so a tick redraws only this text. */
export function Elapsed({ since }: { since: string }) {
  return useElapsedLabel(since);
}

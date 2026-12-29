import { isLinkOn } from "~/components/board/agentWorking.logic";
import { machineOffline } from "~/components/task/runOn.logic";
import { useFleetSelect } from "~/state/fleet";
import type { ActivityLink } from "~/components/board/cardLinks.logic";
import { sessionStatusLook } from "./sessions.logic";
import { threadStatusLook, whileOffline, type StatusLook } from "./statusLook.logic";

/** How a thread's or session's status looks now, its machine being offline included. Null for a thread never read. */
export function useStatusLook(link: ActivityLink | null | undefined): StatusLook | null {
  const offline = useFleetSelect((machines) => machines.some((m) => link && isLinkOn(link, m) && machineOffline(m)));
  if (!link || (link.kind === "t3_thread" && !link.snapshot)) return null;
  const look = link.kind === "t3_thread" ? threadStatusLook(link.snapshot!.status) : sessionStatusLook(link.snapshot);
  return offline ? whileOffline(look) : look;
}

/** The same for a session, which always has a status, if only an unknown one. */
export const useSessionLook = (link: Extract<ActivityLink, { kind: "agent_session" }>): StatusLook =>
  useStatusLook(link) ?? sessionStatusLook(null);

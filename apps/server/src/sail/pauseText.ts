import { automationTitleOf, type SailAutoPause } from "@repo/contracts";
import type { Services } from "../services/types.ts";

// What agents and the merge reasons say of an automation that paused itself in a project (docs/features/sail.md#health-and-hints).

/** Of the reason, which quotes the last run's error: enough to tell what went wrong. */
const REASON_MAX = 400;

const utcTime = (iso: string): string => `${iso.slice(0, 16).replace("T", " ")} UTC`;

const titleOf = (services: Services, key: string): string => automationTitleOf(services.sail.automations(), key);

/** When a pause ends, and who can end it: "Only the user can resume it, …". */
export function pauseEnds(pause: Pick<SailAutoPause, "resumeAt">): string {
  const user = "Only the user can resume it";
  return pause.resumeAt
    ? `It lifts by itself at ${utcTime(pause.resumeAt)}. ${user} sooner`
    : `${user}, in Settings → Sail → Automations; it doesn't lift by itself`;
}

/** The automations paused in a project now, those `only` lets through, a line each for an agent: since when, why, and what ends it. */
export function pauseLines(
  services: Services,
  projectId: string,
  only: (automation: string) => boolean = () => true,
): string[] {
  const pauses = services.sail.autoPausesIn(projectId).filter((pause) => only(pause.automation));
  return pauses.map((pause) => {
    const reason = pause.reason.replace(/\s+/g, " ").trim();
    const why = reason.length > REASON_MAX ? `${reason.slice(0, REASON_MAX - 1)}…` : reason;
    return (
      `Sail's ${titleOf(services, pause.automation)} paused itself in this project at ${utcTime(pause.pausedAt)} and ` +
      `starts nothing here until it is resumed. ${pauseEnds(pause)}. Why: ${why}`
    );
  });
}

/** For a reason that waits on an automation: how it paused itself in the project, or null while it hasn't. */
export function pausedItself(services: Services, automation: string, projectId: string): string | null {
  const pause = services.sail.autoPausesIn(projectId).find((p) => p.automation === automation);
  if (!pause) return null;
  const until = pause.resumeAt
    ? `goes on by itself at ${utcTime(pause.resumeAt)}, or once the user resumes it`
    : "waits for the user to resume it";
  return `${titleOf(services, automation)} paused itself in this project after failing several times, and ${until}`;
}

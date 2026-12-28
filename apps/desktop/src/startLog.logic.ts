import type { DesktopStartTimes } from "@repo/contracts";
import type { ShellPage } from "./shellPage.logic.ts";

// One line for each start of the app, with how long after its process began each stage was reached
// (docs/features/desktop.md#how-long-a-start-takes). Times only: no address, name or token.

const STAGES = {
  server: "server answered",
  "signed-in": "signed in",
  page: "page loaded",
  boards: "boards",
  tasks: "tasks",
  cards: "first cards",
} as const;
type Stage = keyof typeof STAGES;

/** The app's own pages a start can end on. The rest show while something is under way, or wait for a first choice. */
const ENDS: Partial<Record<ShellPage["kind"], string>> = {
  unreachable: "couldn't reach the server",
  "sign-in": "asked to sign in",
  "cortex-stopped": "the server didn't start",
};

/** `startedAt`, and every time given, is in ms since the epoch. Writes once; what comes after is no part of the start. */
export function createStartLog(startedAt: number, write: (line: string) => void, now: () => number = Date.now) {
  const at = new Map<Stage, number>();
  let written = false;
  const end = (why?: string) => {
    if (written) return;
    written = true;
    const took = (Object.keys(STAGES) as Stage[]).flatMap((stage) => {
      const time = at.get(stage);
      return time === undefined ? [] : [`${STAGES[stage]} ${Math.round(time - startedAt)} ms`];
    });
    write(`start: ${[...took, ...(why ? [`${why} ${Math.round(now() - startedAt)} ms`] : [])].join(", ")}`);
  };
  return {
    /** The board may be loaded again before it shows: the last load is the one that did. */
    reached(stage: "server" | "signed-in"): void {
      at.set(stage, now());
    },
    /** The board on screen, as its page timed it. */
    shown(times: DesktopStartTimes): void {
      for (const stage of ["page", "boards", "tasks", "cards"] as const) {
        const time = times[stage];
        if (time !== null) at.set(stage, time);
      }
      end();
    },
    /** A page of the app's own came up in place of the board. */
    stoppedAt(kind: ShellPage["kind"]): void {
      const why = ENDS[kind];
      if (why) end(why);
    },
  };
}

/** Validates the times sent over IPC. */
export function parseStartTimes(value: unknown): DesktopStartTimes | null {
  if (typeof value !== "object" || value === null) return null;
  const given = value as Record<string, unknown>;
  const time = (name: keyof DesktopStartTimes): number | null => {
    const at = given[name];
    return typeof at === "number" && Number.isFinite(at) && at > 0 ? at : null;
  };
  return { page: time("page"), boards: time("boards"), tasks: time("tasks"), cards: time("cards") };
}

import type { SetupFrom, SetupPath, SetupSet, SetupStatus } from "@repo/contracts";
import { createContext, use } from "react";
import type { GuidePlace, GuideStep } from "./setup.logic";

/** What the guide's screens share: where it is, what is there, and the ways on. */
export interface Guide {
  path: SetupPath | null;
  status: SetupStatus | undefined;
  steps: GuideStep[];
  /** Where this step was opened from on its own; empty in the guide's own row of steps. */
  from: readonly SetupFrom[];
  /** What was picked on Sail's step and isn't switched on yet; undefined until something was. */
  set: SetupSet | undefined;
  pickSet: (set: SetupSet) => void;
  choose: (path: SetupPath) => void;
  /**
   * On from a step, done or skipped: back where it was opened, else the next that isn't done, or the end. It does nothing
   * once the user has left the step, so what a step waited for never takes them away from where they went.
   */
  goOn: (step: GuideStep) => Promise<void>;
  /** Whether the user is still on the screen this was read on, for what goes on after a wait. */
  isHere: () => boolean;
  goBack: (step: GuideStep) => void;
  /** One step on its own, which comes back to `here`. */
  openStep: (step: GuideStep, here: SetupFrom & GuidePlace) => void;
  /** Closes the window, to the board. */
  leave: () => void;
}

export const GuideContext = createContext<Guide | null>(null);

export function useGuide(): Guide {
  const guide = use(GuideContext);
  if (!guide) throw new Error("useGuide outside the setup guide's window");
  return guide;
}

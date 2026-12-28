import type { SetupPath, SetupStatus } from "@repo/contracts";
import { createContext, use } from "react";
import type { GuideFrom, GuidePlace, GuideStep } from "./setup.logic";

/** What the guide's screens share: where it is, what is there, and the ways on. */
export interface Guide {
  path: SetupPath | null;
  status: SetupStatus | undefined;
  steps: GuideStep[];
  /** Where this step was opened from on its own; empty in the guide's own row of steps. */
  from: readonly GuideFrom[];
  choose: (path: SetupPath) => void;
  /** On from a step, done or skipped: back where it was opened, else the next that isn't done, or the end. */
  goOn: (step: GuideStep) => Promise<void>;
  goBack: (step: GuideStep) => void;
  /** One step on its own, which comes back to `here`. */
  openStep: (step: GuideStep, here: GuideFrom & GuidePlace) => void;
  /** Closes the window, to the board. */
  leave: () => void;
}

export const GuideContext = createContext<Guide | null>(null);

export function useGuide(): Guide {
  const guide = use(GuideContext);
  if (!guide) throw new Error("useGuide outside the setup guide's window");
  return guide;
}

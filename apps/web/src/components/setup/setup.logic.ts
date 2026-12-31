// The setup guide's rules (docs/features/setup-guide.md): its steps, what is still missing, and what reminds of it. What is
// there comes from the server (`GET /api/setup`), so none of it depends on whether the guide was run.
import {
  t3NotAnswering,
  type Machine,
  type SetupGuide,
  type SetupItem,
  type SetupPath,
  type SetupState,
  type SetupStatus,
} from "@repo/contracts";
import type { SettingsPageId } from "~/components/settings/shell/settingsNav.logic";

export const GUIDE_STEPS = ["agents", "github", "projects", "sail"] as const satisfies readonly SetupItem[];
export type GuideStep = (typeof GUIDE_STEPS)[number];

/** Where the guide is: at the first question, a step, or the end. */
export type GuidePlace = "choose" | GuideStep | "end";

export const isGuidePlace = (value: unknown): value is GuidePlace =>
  value === "choose" || value === "end" || GUIDE_STEPS.some((step) => step === value);

interface Item {
  name: string;
  /** The settings page that has the same. */
  page: SettingsPageId;
  /** What isn't possible without it. */
  without: (path: SetupPath | null) => string;
}

export const SETUP_ITEMS: Record<SetupItem, Item> = {
  agents: { name: "Agents", page: "providers", without: () => "Your agents can't see the board yet." },
  github: {
    name: "GitHub",
    page: "source-control",
    without: (path) =>
      path === "sail" ? "Sail can't open or review pull requests yet." : "Tasks can't show their pull requests yet.",
  },
  projects: {
    name: "Projects",
    page: "projects",
    without: (path) =>
      path === "sail"
        ? "Sail has no code to work on yet."
        : "Your first project is added when an agent logs a task in it.",
  },
  sail: { name: "Sail", page: "automations", without: () => "Sail won't start anything by itself yet." },
  backup: { name: "Backup", page: "backups", without: () => "Your boards aren't backed up." },
};

export const SETUP_ITEM_IDS = Object.keys(SETUP_ITEMS) as SetupItem[];

/** The path, as Settings names it. */
export const PATH_NAMES: Record<SetupPath, string> = { me: "You start your agents", sail: "Sail starts your agents" };

/**
 * A path's steps, in order. GitHub drops out where it was connected before the guide got there; `withGithub` keeps it for
 * someone who connected it in the guide, whose steps shouldn't be counted anew.
 */
export function stepsOf(path: SetupPath | null, status: SetupStatus | undefined, withGithub = false): GuideStep[] {
  return GUIDE_STEPS.filter((step) => {
    if (step === "github") return withGithub || status?.github !== "done";
    return step !== "sail" || path === "sail";
  });
}

const isDone = (status: SetupStatus | undefined, step: GuideStep) => status?.[step] === "done";

/** Whether every step is known to be done: one that can't be said yet isn't missing, but isn't done either. */
export const allDone = (steps: readonly GuideStep[], status: SetupStatus | undefined): boolean =>
  steps.every((step) => isDone(status, step));

/** The first step that isn't done, of those after `after`; the end when none is left. */
export function nextPlace(steps: readonly GuideStep[], status: SetupStatus | undefined, after?: GuideStep): GuidePlace {
  const from = after ? steps.indexOf(after) + 1 : 0;
  return steps.slice(from).find((step) => !isDone(status, step)) ?? "end";
}

/** The step before, or the first question. */
export const placeBefore = (steps: readonly GuideStep[], step: GuideStep): GuidePlace =>
  steps[steps.indexOf(step) - 1] ?? "choose";

/** Where the guide opens again: at what is left, or at the first question. */
export function resumeAt(path: SetupPath | null, status: SetupStatus | undefined): GuidePlace {
  if (path === null) return "choose";
  const next = nextPlace(stepsOf(path, status), status);
  return next === "end" ? "choose" : next;
}

/** "3 short steps": how much of a path is left. */
export function stepsLeft(path: SetupPath, status: SetupStatus | undefined): string {
  const left = stepsOf(path, status).filter((step) => !isDone(status, step)).length;
  return left === 0 ? "All set up" : `${left} short ${left === 1 ? "step" : "steps"}`;
}

export type SegmentState = "now" | "done" | "skipped" | "todo";

/** How a step's segment in the window's header is drawn: one passed that is missing was skipped. */
export function segmentOf(
  step: GuideStep,
  at: GuidePlace,
  steps: readonly GuideStep[],
  state: SetupState,
): SegmentState {
  if (step === at) return "now";
  if (state === "done") return "done";
  if (state === "unknown") return "todo";
  const passed = at === "end" || (at !== "choose" && steps.indexOf(step) < steps.indexOf(at));
  return passed ? "skipped" : "todo";
}

/** What the end lists as not set up: only what is known to be missing. */
export const notSetUp = (steps: readonly GuideStep[], status: SetupStatus): GuideStep[] =>
  steps.filter((step) => status[step] === "missing");

/**
 * What Settings marks: what is known to be missing, less what the user silenced. Sail only for someone who said that it
 * starts their agents. The board works without a backup, so the guide has no step for it and only its mark reminds of it.
 */
export function missingItems(guide: SetupGuide, status: SetupStatus | undefined): SetupItem[] {
  if (!status) return [];
  return ([...stepsOf(guide.path, status), "backup"] satisfies SetupItem[]).filter(
    (item) => status[item] === "missing" && !guide.quiet[item],
  );
}

/** Whether the board's top bar suggests the guide: two or more steps are left. One is what Settings' marks are for. */
export const suggestsSetup = (guide: SetupGuide, status: SetupStatus | undefined): boolean =>
  !guide.buttonDismissed && missingItems(guide, status).filter((item) => item !== "backup").length >= 2;

/** Whether the guide opens by itself: once, and only where there are no agents and no projects, as on a new server. */
export const opensItself = (guide: SetupGuide, status: SetupStatus | undefined): boolean =>
  !guide.opened && guide.path === null && status?.agents === "missing" && status.projects === "missing";

/** The Setup guide row in Settings: its button and what it says. */
export function guideRow(guide: SetupGuide, status: SetupStatus | undefined): { button: string; text: string } {
  if (guide.path === null) {
    return { button: "Start", text: "A few short steps, from connecting your agents to your first task." };
  }
  if (!status) return { button: "Open", text: "Set up your agents, GitHub and projects, step by step." };
  const steps = stepsOf(guide.path, status);
  const names = (some: readonly GuideStep[]) => some.map((step) => SETUP_ITEMS[step].name).join(", ");
  const left = notSetUp(steps, status);
  if (left.length > 0) return { button: "Continue", text: `Still to do: ${names(left)}.` };
  return allDone(steps, status)
    ? { button: "Open", text: "Every step is done. Open it to change how you use the board." }
    : { button: "Open", text: `Not known yet: ${names(steps.filter((step) => !isDone(status, step)))}.` };
}

/** Whether the guide offers to install T3 Code there: not when it runs and only doesn't answer. */
export const offersT3 = ({ t3 }: Pick<Machine, "t3">): boolean => t3?.state === "not-running" && !t3NotAnswering(t3);

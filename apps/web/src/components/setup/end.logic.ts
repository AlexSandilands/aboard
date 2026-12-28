// What the setup guide's end says: the first prompt to paste, and what then happens. It promises only what is switched on
// and there (docs/features/setup-guide.md#how-it-works).
import {
  type Project,
  SAIL_FIX_PRS,
  SAIL_REVIEW_PRS,
  SAIL_START_PLANNED,
  type SetupPath,
  type SetupState,
} from "@repo/contracts";

export interface EndFacts {
  path: SetupPath | null;
  agents: SetupState;
  github: SetupState;
  /** The agent to paste to, by name; null where several or none are connected. */
  agent: string | null;
  /** The board's projects, General left out. */
  projects: ReadonlyArray<Pick<Project, "title" | "repository">>;
  /** The keys of the automations that are on, for all projects. */
  on: readonly string[];
  atOnce: number;
  paused: boolean;
}

export interface EndWords {
  title: string;
  line: string;
  prompt: string;
  next: string[];
  /** Sail is paused, so nothing is started until it is resumed. */
  paused: boolean;
}

export function endWords(facts: EndFacts): EndWords {
  const { path, projects, on, atOnce } = facts;
  const sail = path === "sail";
  // Without git, Sail works in the folder itself, one task at a time, and there is no pull request.
  const plain = projects.filter((p) => p.repository === null);
  const allPlain = projects.length > 0 && plain.length === projects.length;
  // The one to start in: with a repository, as that shows all there is.
  const first = (projects.find((p) => p.repository !== null) ?? projects[0])?.title;
  const starts = on.includes(SAIL_START_PLANNED);
  const prs = !allPlain && facts.github !== "missing";
  const connected = facts.agents !== "missing";
  const agent = facts.agent ?? "your agent";
  const place = projects.length > 1 ? `a project, such as ${first}` : first;

  const prompt = !sail
    ? "Add what we're working on to the board, with a plan, and keep it up to date as you go."
    : starts
      ? "Plan a task on the board with me: … Once I'm happy with the plan, flag it for Sail."
      : `Plan a task on the board with me, then build it${prs ? " and open a pull request" : ""}: …`;

  return {
    title: connected ? "That's enough to start" : "Connect an agent first",
    line: !connected
      ? "The board stays empty until one can see it. Once it can, paste this to it:"
      : sail
        ? `Now start your first task. Paste this to ${agent}${place ? ` in ${place}` : ""}:`
        : `Now give the board its first task. Paste this to ${agent} in ${place ?? "any project"}:`,
    prompt,
    next: sail ? ["The task appears on the board, with its plan.", sailLine()] : ownLines(),
    paused: sail && facts.paused,
  };

  function ownLines(): string[] {
    const lane = projects.length > 1 ? "its project's lane" : first ? `${first}'s lane` : "a lane for that project";
    return [`The task appears on the board by itself, in ${lane}.`, "Its steps tick off as the agent works."];
  }

  function sailLine(): string {
    if (!starts) {
      if (!on.includes(SAIL_REVIEW_PRS) || !prs) return "Your agent does the work itself, until Sail may start tasks.";
      if (facts.paused) return "Your agent does the work. Sail reviews its pull request once you resume it.";
      return `Your agent does the work, and Sail reviews its pull request${on.includes(SAIL_FIX_PRS) ? " and fixes what it finds" : ""}.`;
    }
    if (!first) return "Sail starts it once you've added its project.";
    if (facts.paused) return "Sail is paused, so it starts the task once you resume it.";
    if (allPlain) {
      return `Sail starts it within a minute. It does one task at a time in ${first}, as that has no git repository.`;
    }
    const only = plain[0] ? `, but only one in ${plain[0].title}, as that has no git repository` : "";
    return `Sail starts it within a minute. It has up to ${atOnce} ${atOnce === 1 ? "agent" : "agents"} going at once${only}.`;
  }
}

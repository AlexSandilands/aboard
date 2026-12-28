// What the setup guide's end says: the first prompt to paste, and what then happens. It promises only what is switched on
// and there (docs/features/setup-guide.md#how-it-works).
import {
  type CallerTrust,
  type Machine,
  type Project,
  SAIL_FIX_PRS,
  SAIL_REVIEW_PRS,
  SAIL_START_PLANNED,
  type SetupPath,
  type SetupState,
} from "@repo/contracts";

type EndProject = Pick<Project, "title" | "repository" | "onMachine">;

/** Whether the project has a git host's repository, which pull requests need. */
const hosted = (p: EndProject): boolean => p.repository !== null || Boolean(p.onMachine?.remote);

/**
 * The project that is only a folder on a machine, where there is one such. It may still be a git repository, with no
 * address the board can go by, so its machine is asked. Of several nothing is said by name, so none is asked.
 */
export function folderToAsk<P extends EndProject>(projects: readonly P[]): P | undefined {
  const folders = projects.filter((p) => !hosted(p));
  return folders.length === 1 ? folders[0] : undefined;
}

/**
 * How far the owner trusts the agents the prompt is pasted to: each connected one's machine. One connected on none uses a
 * credential of its own, whose tasks wait. Before any is, that of the machines there are, or of the computer this is.
 */
export function agentsTrust(
  machines: ReadonlyArray<Pick<Machine, "trust"> & { connected: boolean }>,
  agents: SetupState,
  local: boolean,
): CallerTrust[] {
  const connected = machines.filter((m) => m.connected);
  if (connected.length === 0 && agents === "done") return ["ask"];
  const asked = connected.length > 0 ? connected : machines;
  return asked.length > 0 ? [...new Set(asked.map((m) => m.trust))] : [local ? "self" : "ask"];
}

export interface EndFacts {
  path: SetupPath | null;
  /** Every step of the path is known to be done. */
  ready: boolean;
  agents: SetupState;
  github: SetupState;
  /** The agent to paste to, by name; null where several or none are connected. */
  agent: string | null;
  /** `agentsTrust`: whether a task they make waits for the owner (docs/features/cortex.md#machine-trust). */
  trust: readonly CallerTrust[];
  /** The board's projects, General left out. */
  projects: ReadonlyArray<EndProject>;
  /** Whether `folderToAsk`'s folder is in a git repository, as its machine says; null while that isn't known. */
  folderInGit: boolean | null;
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
  const anyHosted = projects.some(hosted);
  // Without git, Sail works in the folder itself, one task at a time. Said only of a folder known to have none.
  const plain = facts.folderInGit === false ? folderToAsk(projects) : undefined;
  // The one to start in: with a repository, as that shows all there is.
  const first = (projects.find(hosted) ?? projects[0])?.title;
  const starts = on.includes(SAIL_START_PLANNED);
  const prs = (anyHosted || projects.length === 0) && facts.github === "done";
  const waits = waitLine();
  /** What Sail does comes after the owner's yes, where the task waits for one. */
  const then = waits ? " then" : "";
  const agent = facts.agent ?? "your agent";
  const place = projects.length > 1 ? `a project, such as ${first}` : first;

  const prompt = !sail
    ? "Add what we're working on to the board, with a plan, and keep it up to date as you go."
    : starts
      ? "Plan a task on the board with me: … Once I'm happy with the plan, flag it for Sail."
      : `Plan a task on the board with me, then build it${prs ? " and open a pull request" : ""}: …`;

  return {
    title: facts.ready
      ? "You're ready"
      : { done: "That's enough to start", unknown: "Your first task", missing: "Connect an agent first" }[facts.agents],
    line: {
      done: sail
        ? `Now start your first task. Paste this to ${agent}${place ? ` in ${place}` : ""}:`
        : `Now give the board its first task. Paste this to ${agent} in ${place ?? "any project"}:`,
      unknown: `The board hasn't heard yet whether an agent is connected. Once one is, paste this to it${place ? ` in ${place}` : ""}:`,
      missing: "The board stays empty until one can see it. Once it can, paste this to it:",
    }[facts.agents],
    prompt,
    next: sail ? ["The task appears on the board, with its plan.", ...(waits ? [waits] : []), sailLine()] : ownLines(),
    paused: sail && facts.paused,
  };

  function ownLines(): string[] {
    const lane = projects.length > 1 ? "its project's lane" : first ? `${first}'s lane` : "a lane for that project";
    return [`The task appears on the board by itself, in ${lane}.`, "Its steps tick off as the agent works."];
  }

  /** What a task waits for before Sail does anything with it, however it is flagged; null where it waits for nothing. */
  function waitLine(): string | null {
    const free = facts.trust.filter((t) => t === "self" || t === "full").length;
    if (free === facts.trust.length) return null;
    const asks = facts.trust.includes("ask");
    if (free > 0) {
      // One from a Trusted machine is approved, and still waits in Backlog for the owner to move it.
      return asks
        ? "If its Sail section says that it needs your approval, give that first. If it is in Backlog, move it to Planned: nothing starts on it before."
        : "If it is in Backlog, move it to Planned: nothing starts on it before.";
    }
    if (!asks) return "Nothing starts on it until you move it to Planned.";
    return "Nothing starts on it until you approve it, flagged or not: move it to Planned yourself, or do what its Sail section says.";
  }

  function sailLine(): string {
    if (!starts) {
      if (!on.includes(SAIL_REVIEW_PRS) || !prs)
        return `Your agent${then} does the work itself, until Sail may start tasks.`;
      if (facts.paused) return `Your agent${then} does the work. Sail reviews its pull request once you resume it.`;
      return `Your agent${then} does the work, and Sail reviews its pull request${on.includes(SAIL_FIX_PRS) ? " and fixes what it finds" : ""}.`;
    }
    if (!first) return `Sail${then} starts it once you've added its project.`;
    if (facts.paused) return `Sail is paused${waits ? " too" : ""}, so it starts the task once you resume it.`;
    if (plain && projects.length === 1) {
      return `Sail${then} starts it within a minute. It does one task at a time in ${first}, as that has no git repository.`;
    }
    // It may take one task at a time, so a number would promise too much.
    if (projects.length === 1 && !anyHosted && facts.folderInGit === null) {
      return `Sail${then} starts it within a minute.`;
    }
    const several = projects.filter((p) => !hosted(p)).length > 1;
    const only = plain
      ? `, but only one in ${plain.title}, as that has no git repository`
      : several
        ? ", but only one in a folder that has no git repository"
        : "";
    return `Sail${then} starts it within a minute. It has up to ${atOnce} ${atOnce === 1 ? "agent" : "agents"} going at once${only}.`;
  }
}

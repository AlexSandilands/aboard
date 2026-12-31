// What the Cortex page says of each machine: how it is in a word, what needs fixing there, and where Cortex itself runs
// (docs/features/fleet.md#the-cortex-page).
import {
  fixOffer,
  machineReadiness,
  noProviderWorks,
  PROVIDERS,
  T3_LINKS_ITEM,
  type FleetResponse,
  type Machine,
  type MachineFixProgress,
  type MachineKind,
  type MachineProjectsView,
  type MachineReadinessView,
  type ProviderId,
  type ReadinessRow,
  type TakesWork,
  type ThreadsBlocked,
  t3Trouble,
} from "@repo/contracts";
import { fixFor } from "../fleet/fixes.logic";
import { asSentence, listWords, plural, t3Line } from "../fleet/fleet.logic";

/** What is picked when no machine is: Cortex itself. No machine's id is a word like it. */
export const CORTEX = "cortex";

/** From here on the cards don't fit: the map becomes a constellation, and search and filters appear. */
export const CARDS_UP_TO = 8;

/** How a machine is, as its dot and its light show it. `resting`: it takes no new work, and has none left. */
export type MachineState = "ready" | "working" | "attention" | "offline" | "connecting" | "resting";

/** What the map and the list show of a machine, and no more, so a report that changes none of it redraws nothing. */
export interface MachineView {
  id: string;
  name: string;
  note: string;
  os: string;
  kind: MachineKind;
  state: MachineState;
  /** The line under its name. */
  line: string;
  /** The agents running on it now; 0 while it isn't connected. */
  running: number;
}

// --- What needs fixing ---

export interface MachineProblem {
  id: string;
  /** The problem in a sentence without a full stop: "Codex isn't installed". */
  title: string;
  /** The same in a few words, for under the machine's name. */
  short: string;
  /** What doesn't work because of it. */
  line: string;
  /** The check it comes from, with its fix; null for one that is set right on another page. */
  row: ReadinessRow | null;
}

const LOGIN_PROVIDERS: Record<string, ProviderId> = { "login:claude": "claude-code", "login:codex": "codex" };

const missing = (name: string) => ({ title: `${name} isn't installed`, short: `${name} missing` });

const sentence = (text: string | null) => (text ? asSentence(text) : "");

/** The projects whose pushes one fix would set right, as one problem. */
function pushProblem(rows: readonly ReadinessRow[], titleOf: (row: ReadinessRow) => string): MachineProblem {
  const [first] = rows as [ReadinessRow];
  const names = rows.map(titleOf);
  return {
    id: first.id,
    title: names.length > 3 ? `Can't push ${names.length} projects` : `Can't push ${listWords(names)}`,
    short: "Can't push",
    line:
      first.fixId === "gh-setup-git"
        ? "Git has no way to sign in to GitHub here."
        : sentence(first.detail) || "Git's push was refused.",
    row: first,
  };
}

function rowProblem(row: ReadinessRow, machine: Machine): MachineProblem {
  const problem = (words: { title: string; short: string }, line: string): MachineProblem => ({
    id: row.id,
    ...words,
    line,
    row,
  });
  const provider = LOGIN_PROVIDERS[row.id];
  if (provider) {
    const name = PROVIDERS[provider].label;
    const words =
      row.state === "missing" ? missing(name) : { title: `${name} isn't signed in`, short: `${name} signed out` };
    return problem(words, `${name} agents can't start here.`);
  }
  switch (row.id) {
    case "login:gh":
      return problem(
        row.state === "missing"
          ? missing("GitHub CLI")
          : { title: "GitHub isn't signed in", short: "GitHub signed out" },
        "Agents here can't open pull requests.",
      );
    case "login:git":
      return row.state === "missing"
        ? problem(missing("Git"), "Agents here can't work on a repository.")
        : problem({ title: "Can't push", short: "Can't push" }, "Git has no way to sign in to GitHub here.");
    case "tmux":
      return problem(missing("tmux"), "Terminal sessions can't open here.");
    case T3_LINKS_ITEM:
      return problem(
        { title: "T3 Code's skill links are broken", short: "Skill links broken" },
        sentence(row.detail) || "Antigravity threads there start without the board's skills.",
      );
    case "t3": {
      const name = PROVIDERS["t3-code"].label;
      const line = "New threads can't start here.";
      switch (machine.t3?.state) {
        case "not-running": {
          const trouble = t3Trouble(machine.t3);
          if (trouble)
            return problem(
              { title: `${name} ${trouble.says}`, short: `${name} ${trouble.label.toLowerCase()}` },
              `${line} It is running there; restart it if this stays.`,
            );
          return problem({ title: `${name} isn't running`, short: `${name} not running` }, `${line} Start it there.`);
        }
        case "read-only":
          return problem({ title: `${name} can only read threads`, short: `${name} is read-only` }, line);
        case "error":
          return problem(
            { title: `${name} refused the connection`, short: `${name} refused` },
            sentence(row.detail) || line,
          );
        default:
          return problem({ title: `${name} isn't connected`, short: `${name} not connected` }, line);
      }
    }
  }
  const cli = PROVIDERS[row.id.slice("cli:".length) as ProviderId]?.label ?? row.name;
  return row.state === "missing"
    ? problem(missing(cli), `${cli} agents can't start here.`)
    : problem({ title: `${cli} can't be used`, short: `${cli} not usable` }, sentence(row.detail));
}

/**
 * What needs the user on a connected machine, each thing once: a CLI that isn't installed fails its login and its
 * sessions, and is one install; the pushes one command sets right are one problem too. `hasProjects` is whether there
 * is a project it could have a folder for.
 */
export function machineProblems(machine: Machine, view: MachineReadinessView, hasProjects: boolean): MachineProblem[] {
  if (machine.connection !== "connected") return [];
  // Windows has no tmux, so there is nothing to fix.
  const windows = machine.os?.id === "windows" || machine.platform?.startsWith("win");
  const rows = view.groups.flatMap((group) => group.missing).filter((row) => !(windows && row.id === "tmux"));
  const uninstalled = new Set(
    rows.flatMap((row) =>
      row.state === "missing" && LOGIN_PROVIDERS[row.id] ? [`cli:${LOGIN_PROVIDERS[row.id]}`] : [],
    ),
  );
  const titles = new Map(machine.pushes?.map((push) => [`push:${push.projectId}`, push.title]));
  const pushes = new Map<string, ReadinessRow[]>();
  const problems: MachineProblem[] = [];
  for (const row of rows) {
    if (uninstalled.has(row.id)) continue;
    if (row.id.startsWith("push:")) {
      const key = row.fix?.command ?? row.id;
      pushes.set(key, [...(pushes.get(key) ?? []), row]);
    } else problems.push(rowProblem(row, machine));
  }
  for (const group of pushes.values()) problems.push(pushProblem(group, (row) => titles.get(row.id) ?? row.name));
  if (noFolders(machine, hasProjects)) {
    problems.push({
      id: "folders",
      title: "No project folders yet",
      short: "No project folders",
      line: "Agents need a copy of a project on this machine to work in.",
      row: null,
    });
  }
  return problems;
}

/** Whether it said it has no project's folder at all, though there are projects. Unknown (null) isn't none. */
const noFolders = (machine: Pick<Machine, "projectsSetUp">, hasProjects: boolean) =>
  hasProjects && machine.projectsSetUp?.length === 0;

/** Whether nothing can run there until its problems are fixed: no agent to start, or no folder to start one in. */
export const isStuck = (
  machine: Machine,
  providersInUse: readonly ProviderId[] | undefined,
  hasProjects: boolean,
): boolean => noFolders(machine, hasProjects) || noProviderWorks(machine, providersInUse);

/**
 * Why T3 Code threads can't start on a machine that takes work, as the server says it. Null where the checks have a
 * problem for its T3 Code already, which they do while something there would use it.
 */
export function threadsLine(
  blocked: ThreadsBlocked | null | undefined,
  problems: readonly MachineProblem[],
): { title: string; line: string; fix: ThreadsBlocked["fix"] } | null {
  if (!blocked || (blocked.fix === "t3" && problems.some((p) => p.id === "t3"))) return null;
  const why = asSentence(blocked.why);
  return {
    title: "T3 Code threads can't start here",
    line: `${why.charAt(0).toUpperCase()}${why.slice(1)}`,
    fix: blocked.fix,
  };
}

/** What the user can do about a problem, right there. */
export type ProblemFix =
  /** The board has the machine run it. */
  | { kind: "run"; label: string; mode: "command" | "agent" }
  /** Only the user can: `lead` says how, before the command. */
  | { kind: "command"; lead: string; command: string; agent: boolean }
  | { kind: "connect-t3" }
  | { kind: "set-up-projects" }
  /** Nothing yet, with why. */
  | { kind: "wait"; why: string }
  | { kind: "none" };

export function problemFix(
  problem: MachineProblem,
  machine: Machine,
  fixes: readonly MachineFixProgress[],
): ProblemFix {
  const { row } = problem;
  if (!row) return { kind: "set-up-projects" };
  if (row.id === "t3") return t3Line(machine).connect ? { kind: "connect-t3" } : { kind: "none" };
  if (row.fixId === "gh-setup-git" && machine.logins?.some((l) => l.name === "gh" && l.state !== "ok"))
    return { kind: "wait", why: "Sign in to GitHub first, then this can be fixed from here." };
  const failed = fixFor(row, fixes)?.commandFailed ?? false;
  const offer = fixOffer(machine, row, failed);
  if (offer.repair) return { kind: "run", label: "Repair", mode: "command" };
  // The same command would likely fail the same way: after that the agent comes first.
  if (failed && offer.agent) return { kind: "run", label: "Let Claude Code try", mode: "agent" };
  if (offer.command) {
    const install = row.fixId?.startsWith("install-") ? problem.title.replace(/ isn't installed$/, "") : null;
    return { kind: "run", label: failed ? "Try again" : install ? `Install ${install}` : "Fix it", mode: "command" };
  }
  if (!row.fix) return { kind: "none" };
  const { command } = row.fix;
  const lead = command.startsWith("sudo ")
    ? "It needs an administrator, so run this on the machine:"
    : row.id.startsWith("login:") && row.state === "failing" && row.id !== "login:gh"
      ? "Run this on the machine and sign in:"
      : "Run this on the machine:";
  return { kind: "command", lead, command, agent: offer.agent };
}

// --- How it is ---

const isUpdating = (machine: Machine) =>
  machine.update?.state === "downloading" || machine.update?.state === "restarting";

/** How long a machine may be away to restart on its new version before it counts as offline. */
const RESTART_MS = 5 * 60_000;

/** Not connected because it is updating: it restarts for that, and is back in a minute or so. */
const isRestarting = (machine: Machine) =>
  machine.connection === "unreachable" &&
  isUpdating(machine) &&
  machine.lastSeenAt !== null &&
  Date.now() - Date.parse(machine.lastSeenAt) < RESTART_MS;

/** Connected, but it hasn't said what it has yet. */
export const isUnread = (machine: Machine) => machine.connection === "connected" && machine.logins === null;

const agents = (n: number) => plural(n, "agent");

export function machineView(
  machine: Machine,
  providersInUse: readonly ProviderId[] | undefined,
  hasProjects: boolean,
): MachineView {
  const problems = machineProblems(machine, machineReadiness(machine, providersInUse), hasProjects);
  return {
    id: machine.id,
    name: machine.name,
    note: machine.note ?? "",
    os: osName(machine),
    // An older runner doesn't say.
    kind: machine.kind ?? "server",
    running: machine.connection === "connected" ? (machine.agentsAtWork ?? 0) : 0,
    ...standing(machine, problems),
  };
}

/** How many things on it want the user. */
export const countProblems = (machine: Machine, problems: readonly MachineProblem[]): number =>
  machine.connection === "connected" ? problems.length + (machine.update?.state === "failed" ? 1 : 0) : 0;

/** What a machine's Takes new work can be, as its setting offers it (fleet.md#a-machine-for-several-boards). */
export const TAKES_WORK: ReadonlyArray<{ value: TakesWork; label: string; line: string }> = [
  { value: "yes", label: "Yes", line: "Any machine can pick it." },
  {
    value: "picked",
    label: "Only tasks I pick it for",
    line: "Any machine leaves it out. Choosing it by name, or under Only these, still works.",
  },
  { value: "no", label: "No", line: "It finishes what it has, then rests." },
];

/** A machine's state, with the line under its name. */
export function standing(machine: Machine, problems: readonly MachineProblem[]): Pick<MachineView, "state" | "line"> {
  switch (machine.connection) {
    case "unreachable":
      return isRestarting(machine) ? { state: "connecting", line: "Updating…" } : { state: "offline", line: "Offline" };
    case "connecting":
      return { state: "connecting", line: "Connecting…" };
    case "needs-update":
      return { state: "attention", line: isUpdating(machine) ? "Updating…" : "Needs an update" };
    case "revoked":
      return { state: "attention", line: "Access revoked" };
    case "connected":
  }
  const wrong = countProblems(machine, problems);
  if (wrong > 0) {
    return { state: "attention", line: wrong > 1 ? `${wrong} things to fix` : (problems[0]?.short ?? "Update failed") };
  }
  if (isUnread(machine)) return { state: "connecting", line: "Checking…" };
  const running = machine.agentsAtWork ?? 0;
  if (running > 0) return { state: "working", line: `${agents(running)} running` };
  if (isUpdating(machine)) return { state: "ready", line: "Updating…" };
  if (machine.heldForUpdate) return { state: "resting", line: "Waits to restart" };
  if (machine.takesWork === "no") return { state: "resting", line: "No new work" };
  return { state: "ready", line: machine.takesWork === "picked" ? "Only picked tasks" : "Ready" };
}

const PLATFORMS: ReadonlyArray<[start: string, name: string]> = [
  ["win", "Windows"],
  ["darwin", "macOS"],
  ["linux", "Linux"],
];

/** Its system, as well as it is known: "Ubuntu 24.04", else "Linux"; empty before it has said. */
export const osName = (machine: Pick<Machine, "os" | "platform">): string =>
  machine.os?.name ?? PLATFORMS.find(([start]) => machine.platform?.startsWith(start))?.[1] ?? machine.platform ?? "";

export interface StatusSummary {
  title: string;
  line: string;
  /** What the status row's end offers. `checks`: Check now, with the checks that passed behind a button. */
  action: "try" | "update" | "add" | "checks" | "none";
}

/** The Status card's first row: how the machine is, and the one thing to do about it. */
export function statusSummary(
  machine: Machine,
  problems: readonly MachineProblem[],
  context: {
    version: string;
    /** "3 hours ago"; null when it has never been seen. */
    lastSeen: string | null;
    providersInUse: readonly ProviderId[] | undefined;
    hasProjects: boolean;
    /** Whether any provider is switched on. */
    providersOn: boolean;
    /** Whether T3 Code threads can't start there. */
    threadsBlocked: boolean;
    /** How many of its projects' own checks fail there. */
    failingChecks: number;
  },
): StatusSummary {
  const { version, lastSeen, providersInUse, hasProjects, providersOn, threadsBlocked, failingChecks } = context;
  switch (machine.connection) {
    case "unreachable":
      if (isRestarting(machine)) return updating(version);
      return {
        title: "Offline",
        line: `${lastSeen ? `Last seen ${lastSeen}. ` : ""}${machine.error ? `${asSentence(machine.error)} ` : ""}It connects again by itself once it's on and online.`,
        action: "try",
      };
    case "connecting":
      return { title: "Connecting…", line: "This usually takes a few seconds.", action: "none" };
    case "revoked":
      return {
        title: "Its access was revoked",
        line: "To bring it back, add it again and run the command you're given on that machine.",
        action: "add",
      };
    case "needs-update": {
      if (isUpdating(machine)) return updating(version);
      const runs = `It runs ${machine.version ?? "an older version"} and Cortex is on ${version}.`;
      if (machine.versionState === "newer")
        return { title: "Newer than Cortex", line: `${runs} Update Cortex to work with it again.`, action: "none" };
      const how = updateHow(machine);
      return {
        title: "Too old to work with Cortex",
        line: `${runs} It finishes the tasks it holds, and gets no new ones until it's updated.${how ? ` ${how}` : ""}`,
        // An update that waits or failed has its own row, with its own button.
        action: how || machine.update ? "none" : "update",
      };
    }
    case "connected":
  }
  const wrong = countProblems(machine, problems);
  if (wrong > 0) {
    const line = isStuck(machine, providersInUse, hasProjects)
      ? "Nothing can run here until then."
      : wrong === 1
        ? "Everything else works here."
        : "The rest works here.";
    return { title: wrong === 1 ? "1 thing to fix" : `${wrong} things to fix`, line, action: "checks" };
  }
  if (isUnread(machine)) return { title: "Checking…", line: "It is saying what it has set up.", action: "none" };
  if (isUpdating(machine)) return updating(version);
  const running = machine.agentsAtWork ?? 0;
  if (machine.takesWork === "no") {
    return {
      title: "Not taking new work",
      line: running
        ? `${agents(running)} still running. It finishes what it has.`
        : "Change Takes new work, below, to use it again.",
      action: "checks",
    };
  }
  if (!providersOn)
    return { title: "Nothing to run yet", line: "No provider is on, so no agent starts here.", action: "checks" };
  return {
    title:
      running > 0
        ? `${agents(running)} running`
        : machine.takesWork === "picked"
          ? "Ready for tasks you pick it for"
          : "Ready for work",
    line:
      failingChecks > 0
        ? `${plural(failingChecks, "project check")} ${failingChecks === 1 ? "fails" : "fail"} here: see Projects, below.`
        : threadsBlocked
          ? "Work can run here, but not in a T3 Code thread."
          : "Everything it needs is set up.",
    action: "checks",
  };
}

const updating = (version: string): StatusSummary => ({
  title: `Updating to ${version}…`,
  line: "It restarts by itself, and is back in a minute or so.",
  action: "none",
});

/** How a machine that can't update itself is updated; null for one that can. */
function updateHow(machine: Machine): string | null {
  if (machine.updatesWithApp) return "It is part of the app there: update that.";
  if (machine.selfUpdate === false) return "Run the install command on it again.";
  return null;
}

export interface UpdateRowView {
  state: "waiting" | "updating" | "failed" | "available" | "behind" | "ahead";
  title: string;
  line: string;
  /** The button beside it, and whether it updates without waiting for the agents there. */
  action: { label: string; now: boolean } | null;
}

/**
 * The row about a machine's version, or null while there is nothing to say of it. One too old to work with Cortex has it
 * only for an update that waits or failed: its first row says the rest.
 */
export function updateRow(
  machine: Machine,
  version: string,
  problems: readonly MachineProblem[],
): UpdateRowView | null {
  const tooOld = machine.connection === "needs-update" && machine.versionState !== "newer" && !updateHow(machine);
  if (machine.connection !== "connected" && !tooOld) return null;
  const mine = machine.version ?? "an older version";
  const from = `${mine} → ${version}`;
  const running = machine.runsInFlight ?? 0;
  switch (machine.update?.state) {
    case "waiting":
      return {
        state: "waiting",
        title: "Update waiting",
        line: `${from}, once ${running ? `its ${agents(running)} ${running === 1 ? "finishes" : "finish"}` : "its agents finish"}. Updating now stops ${running === 1 ? "it" : "them"}.`,
        action: { label: "Update now", now: true },
      };
    case "downloading":
    case "restarting": {
      // Said by the first row already, unless that says something is wrong.
      if (tooOld || problems.length === 0) return null;
      const { title, line } = updating(version);
      return { state: "updating", title, line, action: null };
    }
    case "failed":
      return {
        state: "failed",
        title: "The update failed",
        line: `Still on ${mine}. ${sentence(machine.update.error)}`.trim(),
        action: { label: "Try again", now: false },
      };
    case undefined:
    case "idle":
  }
  if (tooOld) return null;
  if (machine.versionState === "newer")
    return {
      state: "ahead",
      title: "Newer than Cortex",
      line: `It runs ${mine} and Cortex is on ${version}. Update Cortex: a machine never goes back a version.`,
      action: null,
    };
  if (machine.versionState !== "older") return null;
  const how = updateHow(machine);
  if (how) return { state: "behind", title: "Update available", line: `${from}. ${how}`, action: null };
  return {
    state: "available",
    title: "Update available",
    line: `${from}. ${running ? "Waits for its agents to finish." : "It restarts by itself."}`,
    action: { label: "Update", now: false },
  };
}

/**
 * The machine this one may be a new install of, to ask the user about; null for none. Two computers in contact that share
 * a name are left alone.
 */
export function reinstalledOf(machine: Machine, machines: readonly Machine[]): Machine["replaces"] {
  const old = machine.replaces;
  if (!old || machine.connection !== "connected") return null;
  return old.refusal && machines.find((m) => m.id === old.id)?.connection === "connected" ? null : old;
}

// --- What passed ---

export interface PassedCheck {
  id: string;
  name: string;
  /** "Signed in"; for one that couldn't be made, that. */
  words: string;
  known: boolean;
}

const PASS_WORDS: Record<string, string> = {
  "login:claude": "Signed in",
  "login:codex": "Signed in",
  "login:gh": "Signed in",
  "login:git": "Signed in",
};

/** The checks with nothing to fix, pushes as one line, and those that couldn't be made said to be so. */
export function passedChecks(view: MachineReadinessView): PassedCheck[] {
  const rows = view.groups
    .flatMap((group) => group.rows)
    .filter((row) => row.state === "ok" || row.state === "unknown");
  const provider = new Set(rows.flatMap((row) => (LOGIN_PROVIDERS[row.id] ? [`cli:${LOGIN_PROVIDERS[row.id]}`] : [])));
  const pushes = rows.filter((row) => row.id.startsWith("push:"));
  const checks = rows.flatMap((row): PassedCheck[] => {
    // Signed in says it is installed.
    if (provider.has(row.id) || row.id.startsWith("push:")) return [];
    const signedIn = LOGIN_PROVIDERS[row.id];
    const name = signedIn
      ? PROVIDERS[signedIn].label
      : row.id === "login:gh"
        ? "GitHub"
        : row.id.startsWith("cli:")
          ? (PROVIDERS[row.id.slice(4) as ProviderId]?.label ?? row.name)
          : row.name;
    const known = row.state === "ok";
    return [{ id: row.id, name, words: known ? (PASS_WORDS[row.id] ?? row.words) : row.words, known }];
  });
  if (pushes.length > 0) {
    const ok = pushes.filter((row) => row.state === "ok").length;
    checks.push({
      id: "pushes",
      name: "git push",
      words: ok > 0 ? `Works for ${plural(ok, "project")}` : pushes[0]!.words,
      known: ok > 0,
    });
  }
  return checks;
}

// --- What is on it, and set elsewhere ---

/** Its agent CLIs that are signed in: "Claude Code and Codex signed in". */
export function signedInLine(
  machine: Pick<Machine, "logins">,
  providersInUse: readonly ProviderId[] | undefined,
): string {
  if (!machine.logins) return "Not known yet";
  const names = machine.logins.flatMap((login) => {
    const provider = LOGIN_PROVIDERS[`login:${login.name}`];
    const wanted = provider && (providersInUse?.includes(provider) ?? true);
    return wanted && login.state === "ok" ? [PROVIDERS[provider].label] : [];
  });
  return names.length > 0 ? `${listWords(names)} signed in` : "None signed in";
}

/** Its projects' folders: "4 of 5 set up · 2 checks failing"; empty while they can't be read. */
export function foldersLine(view: MachineProjectsView | undefined, failingChecks: number): string {
  if (!view || view.blocked) return "";
  const ready = view.projects.filter((p) => p.state === "ready").length;
  if (ready === 0) return "None set up";
  const checks = failingChecks > 0 ? ` · ${plural(failingChecks, "check")} failing` : "";
  return `${ready} of ${view.projects.length} set up${checks}`;
}

// --- Search and filters ---

export type MachineFilter = "all" | "working" | "attention" | "offline";

export const FILTERS: ReadonlyArray<{ id: MachineFilter; label: string }> = [
  { id: "all", label: "All" },
  { id: "working", label: "Working" },
  { id: "attention", label: "Needs attention" },
  { id: "offline", label: "Offline" },
];

export const isWorking = (machine: Pick<MachineView, "running">) => machine.running > 0;

const inFilter = (machine: MachineView, filter: MachineFilter): boolean =>
  filter === "all" || (filter === "working" ? isWorking(machine) : machine.state === filter);

/**
 * What of the machines the user chose to have on the map: a filter that dims the rest leaves them all there. Not how many
 * that is, which changes by itself as machines join and agents stop.
 */
export const chosenOnMap = ({
  query,
  filter,
  only,
}: {
  query: string;
  filter: MachineFilter;
  only: boolean;
}): string => {
  const wanted = query.trim().toLowerCase();
  return only && (wanted !== "" || filter !== "all") ? `${filter} ${wanted}` : "";
};

/** Whether a machine is one of those a search and a filter leave. The search reads its name, note and system. */
export function matches(machine: MachineView, query: string, filter: MachineFilter): boolean {
  const wanted = query.trim().toLowerCase();
  if (wanted && !`${machine.name} ${machine.note} ${machine.os}`.toLowerCase().includes(wanted)) return false;
  return inFilter(machine, filter);
}

export const countByFilter = (machines: readonly MachineView[]): Record<MachineFilter, number> => ({
  all: machines.length,
  working: machines.filter((m) => inFilter(m, "working")).length,
  attention: machines.filter((m) => inFilter(m, "attention")).length,
  offline: machines.filter((m) => inFilter(m, "offline")).length,
});

// --- Where Cortex runs ---

export interface CortexHome {
  icon: "laptop" | "server" | "cloud";
  /** "Running on this computer"; empty while it isn't known whether it is this one. */
  line: string;
}

/**
 * Where Cortex runs, seen from here. `here` is whether it is on the computer this window is on: the server let the
 * browser in for that, or the desktop app's runner is the one inside Cortex. Undefined until it is known.
 */
export function cortexHome(cortexOn: FleetResponse["cortexOn"], here: boolean | undefined): CortexHome {
  if (cortexOn === "cloud") return { icon: "cloud", line: "Running in the cloud" };
  if (here === undefined) return { icon: "server", line: "" };
  return here
    ? { icon: "laptop", line: "Running on this computer" }
    : { icon: "server", line: "Running on another computer" };
}

/** Whether `machine` is the computer this window is on: the app's own runner, or Cortex's where Cortex is here. */
export const isThisComputer = (
  machine: Pick<Machine, "instanceId" | "thisComputer">,
  seen: { local: boolean | undefined; instanceId: string | null },
): boolean => machine.instanceId === seen.instanceId || (machine.thisComputer && seen.local === true);

// --- Links to a part of the page ---

/** What a settings target on this page picks: a machine, or Cortex for its own settings. Null for the page itself. */
export function pickedByTarget(target: string): string | null {
  if (/^(board\.time-zone|server\.moves|server\.updates)(\.|$)/.test(target)) return CORTEX;
  return /^server\.fleet\.machine\.([^.]+)/.exec(target)?.[1] ?? null;
}

/** Whether a link is to the list itself, which on a phone gives way to one machine's settings. */
export const isListTarget = (target: string): boolean => target === "server.fleet" || target === "server.fleet.add";

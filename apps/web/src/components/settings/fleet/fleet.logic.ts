// Pure helpers for Settings › Server › Fleet: what a machine's closed row says, and the sentences in it.
import {
  BRAND,
  SERVER_LAUNCHER_NAME,
  machineReadiness,
  type CallerTrust,
  type Machine,
  type MachineTrust,
  type MachineCloneUrl,
  type MachineProjectState,
  type MachineProjectT3,
  type MachineProjectView,
  type MachineT3State,
  type ProviderId,
  type ReadinessGroupView,
  type ReadinessRow,
} from "@repo/contracts";
import type { StatusTone } from "../shell/settingsLayout";

export type BadgeTone = "success" | "warning" | "error" | "info";

export interface MachineSummary {
  tone: StatusTone;
  /** "Connected", "Can't be reached", …: the status dot's label and the open row's first line. */
  text: string;
  /** What is wrong or going on, named on the open row's first line. */
  badges: Array<{ tone: BadgeTone; label: string }>;
  /** Whether the row opens by itself: the machine needs something from the user. */
  attention: boolean;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** "a", "a and b", "a, b and c". */
export const listWords = (words: readonly string[]): string =>
  words.length <= 1 ? (words[0] ?? "") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;

/** A check as a tile names it: short, since the tile lists every one that needs the user. */
const shortName = (row: ReadinessRow): string => (row.id.startsWith("push:") ? "git push" : row.name);

/** A tile's second line: what the group unlocks when it is ready, else what stands in its way. */
export function groupNeeds(group: ReadinessGroupView): string {
  if (group.state === "ready") return group.what;
  if (group.missing.length === 0) return "Can't tell yet";
  const names = [...new Set(group.missing.map(shortName))];
  return `${listWords(names)} ${group.missing.every((r) => r.state === "missing") ? "missing" : "to fix"}`;
}

export function machineSummary(machine: Machine, providersInUse?: readonly ProviderId[]): MachineSummary {
  const view = machineReadiness(machine, providersInUse);
  const headless = view.groups.find((g) => g.id === "headless")?.missing ?? [];
  const missing = headless.filter((row) => row.id.startsWith("login:")).length;
  const failingPushes = headless.filter((row) => row.id.startsWith("push:")).length;
  const noSessions = view.groups.find((g) => g.id === "cli")?.state === "unavailable";
  const badges: MachineSummary["badges"] = [];
  if (machine.connection === "connected" && missing > 0) {
    badges.push({ tone: "warning", label: `${plural(missing, "login")} missing` });
  }
  if (machine.connection === "connected" && failingPushes > 0) {
    badges.push({ tone: "warning", label: `Can't push ${plural(failingPushes, "project")}` });
  }
  if (machine.connection === "connected" && noSessions) badges.push({ tone: "error", label: "No CLI sessions" });
  const update = machine.update?.state;
  if (update === "waiting") badges.push({ tone: "info", label: "Update waiting" });
  if (update === "downloading" || update === "restarting") badges.push({ tone: "info", label: "Updating" });
  if (update === "failed") badges.push({ tone: "error", label: "Update failed" });

  const states: Record<Machine["connection"], [StatusTone, string]> = {
    connected: ["success", "Connected"],
    connecting: ["muted", "Connecting"],
    unreachable: ["danger", "Can't be reached"],
    "needs-update": ["warning", "Needs updating"],
    revoked: ["warning", "Credential revoked"],
  };
  const [connectionTone, text] = states[machine.connection];
  const runs = machine.runsInFlight ? ` · ${plural(machine.runsInFlight, "run")}` : "";
  // The closed row is its name and this dot alone, so a connected machine that needs something says so by its colour.
  const wanting = badges.some((badge) => badge.tone === "warning" || badge.tone === "error");
  return {
    tone: connectionTone === "success" && wanting ? "warning" : connectionTone,
    text: `${text}${runs}`,
    badges,
    attention:
      machine.connection === "unreachable" ||
      machine.connection === "needs-update" ||
      machine.connection === "revoked" ||
      missing > 0 ||
      failingPushes > 0 ||
      update === "failed",
  };
}

/** The levels the owner picks from for a joined machine, and what each does to its agents' tasks. */
export const TRUST_LEVELS: ReadonlyArray<{
  value: MachineTrust;
  label: string;
  line: string;
}> = [
  {
    value: "ask",
    label: "Ask",
    line: "Its agents' tasks wait for you: nothing starts them until you approve.",
  },
  {
    value: "trusted",
    label: "Trusted",
    line: "Its agents' tasks are approved and land in Backlog. Sail starts one once you move it to Planned and it is flagged.",
  },
  {
    value: "full",
    label: "Full trust",
    line: "Its agents' tasks are approved. Sail starts them only when they're flagged, which agents do only when told to.",
  },
];

/** What the trust part says for a level; this computer's own runner (`self`) has no choice to make. */
export function trustLine(trust: CallerTrust): string {
  if (trust === "self") return "Always trusted: this computer. Its agents act for you, as you do on the board.";
  return TRUST_LEVELS.find((level) => level.value === trust)!.line;
}

/** The badge for a level, in the machine's open row. Ask, the default, needs none. */
export function trustBadge(trust: CallerTrust | null): { tone: "info"; label: string } | null {
  if (trust === "trusted") return { tone: "info", label: "Trusted" };
  if (trust === "full") return { tone: "info", label: "Full trust" };
  if (trust === "self") return { tone: "info", label: "Always trusted" };
  return null;
}

/** Whether changing a machine's trust asks first: only a raise to Full trust, which lets Sail start tasks with no step of yours. */
export const confirmsTrust = (from: CallerTrust, to: MachineTrust): boolean => to === "full" && from !== "full";

/** `text` as a sentence to carry on from: one full stop at its end, whether or not it came with one. */
export const asSentence = (text: string): string => `${text.trim().replace(/[.!?]+$/, "")}.`;

export interface VersionLine {
  badge: { tone: BadgeTone; label: string } | null;
  text: string;
  /** The button beside it, and whether it updates without waiting for runs. */
  action: { label: string; now: boolean; hint: string | null } | null;
}

/** The Version section's sentence: where the machine's version stands against the board's, and any update. */
export function versionLine(machine: Machine, boardVersion: string): VersionLine {
  const version = machine.version ?? "an unknown version";
  const runs = machine.runsInFlight ?? 0;
  const update = machine.update;
  if (update?.state === "waiting") {
    return {
      badge: { tone: "info", label: "Update waiting" },
      text:
        runs > 0
          ? `${version} → ${boardVersion} once its ${plural(runs, "run")} ${runs === 1 ? "finishes" : "finish"}.`
          : `${version} → ${boardVersion} once its runs finish.`,
      action: { label: "Update now", now: true, hint: "Ends the runs in flight." },
    };
  }
  if (update?.state === "downloading") {
    return { badge: { tone: "info", label: "Updating" }, text: `Downloading ${boardVersion}…`, action: null };
  }
  if (update?.state === "restarting") {
    return { badge: { tone: "info", label: "Updating" }, text: `Restarting on ${boardVersion}…`, action: null };
  }
  if (update?.state === "failed") {
    return {
      badge: { tone: "error", label: "Update failed" },
      text: `Still on ${version}. ${update.error ?? "The update failed."}`,
      action: { label: "Try again", now: false, hint: null },
    };
  }
  if (machine.versionState === "same") {
    return {
      badge: null,
      text: machine.updatesWithApp
        ? `${version}, the same as this board. It runs inside ${BRAND.name} on ${machine.name} and updates with it.`
        : `${version}, the same as this board. Updates follow the board by themselves.`,
      action: null,
    };
  }
  if (machine.versionState === "newer") {
    return {
      badge: { tone: "warning", label: "Newer than this board" },
      text: `${version}; this board is ${boardVersion}. Update the board: a machine is never moved back a version.`,
      action: null,
    };
  }
  if (machine.versionState === "older") {
    // Part of the app on that machine, which keeps itself up to date: only updating the app there moves it.
    if (machine.updatesWithApp) {
      return {
        badge: { tone: "warning", label: "Behind this board" },
        text: `${version}; this board is ${boardVersion}. It runs inside ${BRAND.name} on ${machine.name}, which updates itself: update ${BRAND.name} there.`,
        action: null,
      };
    }
    if (machine.selfUpdate === false) {
      return {
        badge: { tone: "warning", label: "Behind this board" },
        text: `${version}; this board is ${boardVersion}. It wasn't installed by the install script, so it can't update itself: run the install command on it again.`,
        action: null,
      };
    }
    return {
      badge: { tone: "info", label: "Behind this board" },
      text: `${version}; this board is ${boardVersion}.`,
      action: { label: "Update", now: false, hint: "Waits for its runs to finish." },
    };
  }
  return { badge: null, text: "Not known until it has answered once.", action: null };
}

/** How the machine's own T3 Code reads in its badge. */
export const T3_BADGES: Record<MachineT3State, { tone: BadgeTone; label: string }> = {
  connected: { tone: "success", label: "Connected" },
  "read-only": { tone: "warning", label: "Read-only" },
  "not-connected": { tone: "warning", label: "Not connected" },
  "not-running": { tone: "info", label: "Not running" },
  error: { tone: "error", label: "Connection refused" },
};

export interface T3Line {
  badge: { tone: BadgeTone; label: string } | null;
  text: string;
  /** Whether the pairing-link input shows: not for a machine that takes another board's connection, or can't be asked. */
  connect: boolean;
}

/** The "T3 Code on the machine" part: where the machine's own T3 Code stands, and whether it can be connected here. */
export function t3Line(machine: Machine): T3Line {
  const name = machine.name;
  if (machine.connection !== "connected") {
    return {
      badge: null,
      text:
        machine.connection === "needs-update"
          ? "Not read while the machine can't be talked to."
          : "Read once the machine is connected.",
      connect: false,
    };
  }
  // A board on that machine runs it, and its own T3 Code connection is the one the runner uses. A Cortex's runner has
  // one of its own, connected from here as any runner's is.
  const shared = machine.clonesProjects
    ? `${name} runs tasks inside ${BRAND.name} there, which shares its T3 Code connection: connect T3 Code in ${BRAND.name}'s Settings on ${name}.`
    : null;
  if (!machine.t3) {
    // No status read since the board started (or the last read failed): nothing is known yet.
    if (machine.runsInFlight === null)
      return { badge: null, text: shared ?? "Read once the machine answers.", connect: false };
    // A newer runner can connect it; this board just can't read the state it reports.
    if (machine.versionState === "newer") {
      return {
        badge: null,
        text: shared ?? `${name} reports a state this board's version doesn't know; update the board to see it.`,
        connect: !shared,
      };
    }
    return {
      badge: null,
      text:
        shared ??
        `${name} runs a version that can't connect its T3 Code from here; update it first, or connect it on ${name}.`,
      connect: false,
    };
  }
  const badge = T3_BADGES[machine.t3.state];
  if (shared) return { badge, text: shared, connect: false };
  const detail = machine.t3.detail ? asSentence(machine.t3.detail) : null;
  // T3 Code there is often only the desktop app's SSH environment, so point at that, not at an app on the machine.
  const where = `in T3 Code's environment for ${name}, under Settings → Connections`;
  const texts: Record<MachineT3State, string> = {
    connected: `Threads of the tasks ${name} holds start in its own T3 Code.`,
    "read-only": `${detail ?? "This connection can only read threads."} Pair a link that allows “Operate tasks”.`,
    "not-connected": `${name} has no connection to its T3 Code yet. Create a pairing link ${where}, and paste it here.`,
    "not-running": `Start it on ${name} to connect it.`,
    // T3 Code's own sentence already says to pair again.
    error: `${detail ?? "T3 Code refused the connection."} Make one ${where}.`,
  };
  return { badge, text: texts[machine.t3.state], connect: true };
}

export interface ReadinessVerdict {
  tone: StatusTone;
  text: string;
}

/**
 * The machine's readiness in a line, from what the board would start there: nothing is ready while no provider is on,
 * or while no project has a folder on it, whatever its checks say.
 */
export function readinessVerdict({
  view,
  needs,
  providersOn,
  projects,
}: {
  view: { groups: readonly ReadinessGroupView[] };
  /** How many checks need the user. */
  needs: number;
  providersOn: number;
  /** Null when they couldn't be read: that is not "none". */
  projects: readonly Pick<MachineProjectView, "state">[] | null;
}): ReadinessVerdict {
  if (providersOn === 0) return { tone: "warning", text: "No provider is on, so nothing runs here." };
  if (needs > 0) return { tone: "warning", text: `${plural(needs, "thing")} to fix.` };
  if (projects === null) return { tone: "muted", text: "Its projects couldn't be read." };
  // Only a folder known to be there counts: an unknown one may have no path at all.
  if (projects.length > 0 && !projects.some((p) => p.state === "ready")) {
    return projects.some((p) => p.state === "unknown")
      ? { tone: "muted", text: "Its projects' folders aren't known yet." }
      : { tone: "warning", text: "No project has a folder here yet." };
  }
  if (view.groups.some((g) => g.state === "unknown")) return { tone: "muted", text: "Some checks can't be made yet." };
  const ready = view.groups.filter((g) => g.state === "ready").map((g) => g.title);
  return ready.length > 0
    ? { tone: "success", text: `Ready for ${listWords(ready)}.` }
    : { tone: "warning", text: "Not ready." };
}

/**
 * The projects the verdict goes by, from the machine's project read. A failed read is not an empty list, and a failed
 * refresh wins over the list read before it, so the line doesn't stay Ready on what may be gone; one still on its way
 * is unknown.
 */
export function projectsForVerdict(read: {
  data: { projects: readonly Pick<MachineProjectView, "state">[] } | undefined;
  error: Error | null;
}): readonly Pick<MachineProjectView, "state">[] | null {
  if (read.error) return null;
  return read.data ? read.data.projects : [{ state: "unknown" }];
}

// --- Each project's folder on the machine (docs/features/fleet.md#projects-on-a-machine) ---

/** How a project's checkout on a machine reads on its row. */
export const CHECKOUT_BADGES: Record<MachineProjectState, { tone: BadgeTone | "outline"; label: string }> = {
  ready: { tone: "success", label: "Set up" },
  missing: { tone: "error", label: "Folder missing" },
  "not-set-up": { tone: "outline", label: "Not set up" },
  unknown: { tone: "outline", label: "Not known yet" },
};

/** What the row says under the project's name, and the button it offers. */
export function checkoutLine(view: Pick<MachineProjectView, "state" | "path" | "clone">): {
  text: string | null;
  action: string | null;
} {
  if (view.clone?.state === "running") return { text: view.clone.progress ?? "Starting the clone…", action: null };
  switch (view.state) {
    case "ready":
      return { text: view.path, action: "Use another folder…" };
    case "missing":
      return { text: `${view.path ?? "The folder"} isn't there any more. Choose it again.`, action: "Set up again…" };
    case "not-set-up":
      // The badge says it isn't set up, and the button what to do.
      return { text: null, action: "Set up…" };
    case "unknown":
      return { text: null, action: null };
  }
}

/** Where to offer a clone first: a folder named after the repository in the home folder. */
export function defaultCloneFolder(remote: string): string {
  const name = remote.split("/").pop() || "repo";
  return `~/${name}`;
}

/** How a clone URL reads in the dialog, with what is known of pushing over it. */
export function cloneUrlNote(url: Pick<MachineCloneUrl, "transport" | "pushes">, machineName: string): string | null {
  if (url.pushes === true) return `pushes work from ${machineName}`;
  if (url.pushes === false) return `pushes fail from ${machineName}`;
  return null;
}

// --- The checkout as a project in the machine's own T3 Code (docs/features/fleet.md#its-project-in-t3-code) ---

export type CheckoutT3Action = "add" | "add-again" | "connect";

/**
 * The line under a set-up checkout saying whether the machine's T3 Code has it, and the one thing to do about it:
 * add it, add it again, or connect T3 Code there. Null for a checkout that isn't set up, which has nothing to match.
 */
export function checkoutT3Line(
  view: Pick<MachineProjectView, "state" | "clone">,
  t3: MachineProjectT3 | undefined,
  machineName: string,
  adding: boolean,
): { text: string; action: CheckoutT3Action | null; pending: boolean } | null {
  if (view.state !== "ready" || view.clone?.state === "running") return null;
  const on = `T3 Code on ${machineName}`;
  if (adding) return { text: `Adding it to ${on}…`, action: null, pending: true };
  if (!t3) return { text: `Checking ${on}…`, action: null, pending: true };
  const why = t3.detail ? ` ${asSentence(t3.detail)}` : "";
  switch (t3.state) {
    case "in-t3":
      return {
        text:
          t3.via === "repository" && t3.t3Project
            ? `In ${on} as ${t3.t3Project.title}, ${t3.t3Project.path}: another clone of the same repository.`
            : `In ${on}.`,
        action: null,
        pending: false,
      };
    case "not-in-t3":
      return { text: `Not in ${on}.${why}`, action: t3.canAdd ? "add" : null, pending: false };
    case "gone":
      return {
        text: `Its project in ${on} was removed.${why}`,
        action: t3.canAdd ? "add-again" : null,
        pending: false,
      };
    case "not-connected":
      return { text: t3.detail ? asSentence(t3.detail) : `${on} isn't connected.`, action: "connect", pending: false };
    case "unavailable":
      return {
        text: t3.detail ? asSentence(t3.detail) : `Can't tell whether ${on} has it.`,
        action: null,
        pending: false,
      };
  }
}

export const CHECKOUT_T3_ACTIONS: Record<CheckoutT3Action, string> = {
  add: "Add",
  "add-again": "Add again",
  connect: "Connect…",
};

/**
 * What removing a machine leaves behind. This computer's runner is part of the server's own install: its service runs
 * the server too, so uninstalling it would stop every board, and the runner joins again when the server next starts.
 */
export function removeMachineText(machine: Pick<Machine, "trust" | "updatesWithApp">): string {
  if (machine.trust === "self" || machine.updatesWithApp)
    return "It is this computer's own runner: it joins again when the server next starts.";
  return `The runner stays installed there; ${SERVER_LAUNCHER_NAME} service uninstall removes it.`;
}

/**
 * The reset of a machine's own limits: it takes the default board's Sail limits for every board the machine works for,
 * whichever board the page is on, so it names that board (and the scope, with several).
 */
export function resetLimitsLabel(
  list: { current?: string; boards: readonly { name: string; isDefault: boolean }[] } | undefined,
  severalBoards: boolean,
): string {
  const named = list?.boards.find((b) => b.isDefault)?.name;
  const whose = named ? `${named}'s` : "the default board's";
  return `Use ${whose} limits${severalBoards ? " for every board" : ""}`;
}

// Pure helpers for a machine and what is on it: its T3 Code, its projects' folders, and trusting or removing it.
import {
  BRAND,
  SERVER_LAUNCHER_NAME,
  type CallerTrust,
  type Machine,
  type MachineTrust,
  type MachineCloneUrl,
  type MachineProjectState,
  type MachineProjectT3,
  type MachineProjectView,
  type MachineT3State,
  t3NotAnswering,
} from "@repo/contracts";

export type BadgeTone = "success" | "warning" | "error" | "info";

export const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** "a", "a and b", "a, b and c". */
export const listWords = (words: readonly string[]): string =>
  words.length <= 1 ? (words[0] ?? "") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;

/** What becomes of the tasks a joined machine's agents create: the levels of trust the owner picks from. */
export const TRUST_LEVELS: ReadonlyArray<{
  value: MachineTrust;
  label: string;
  line: string;
}> = [
  {
    value: "ask",
    label: "Wait for me",
    line: "Nothing starts them until you approve.",
  },
  {
    value: "trusted",
    label: "Go to Backlog",
    line: "Approved. Sail starts one once you plan it and flag it.",
  },
  {
    value: "full",
    label: "Can start by themselves",
    line: "Approved. Sail starts the flagged ones with no step of yours.",
  },
];

/** Whether changing a machine's trust asks first: only a raise to full trust, which lets Sail start tasks with no step of yours. */
export const confirmsTrust = (from: CallerTrust, to: MachineTrust): boolean => to === "full" && from !== "full";

/** `text` as a sentence to carry on from: one full stop at its end, whether or not it came with one. */
export const asSentence = (text: string): string => `${text.trim().replace(/[.!?]+$/, "")}.`;

/**
 * Why the Set up form can't be used now though the project is in the machine's list: that list is kept while the machine
 * is away (the board's map) and when reading it again fails. Null while it can be.
 */
export function setUpBlocked(
  read: { data?: { blocked: string | null } | undefined; error: Error | null },
  machine: Pick<Machine, "name" | "connection" | "error">,
): string | null {
  if (machine.connection !== "connected") return asSentence(machine.error ?? `${machine.name} isn't connected`);
  if (read.error) return `Couldn't read ${machine.name}'s projects. ${asSentence(read.error.message)}`;
  return read.data?.blocked ? asSentence(read.data.blocked) : null;
}

/** How the machine's own T3 Code reads in its badge. */
export const T3_BADGES: Record<MachineT3State, { tone: BadgeTone; label: string }> = {
  connected: { tone: "success", label: "Connected" },
  "read-only": { tone: "warning", label: "Read-only" },
  "not-connected": { tone: "warning", label: "Not connected" },
  "not-running": { tone: "info", label: "Not running" },
  error: { tone: "error", label: "Connection refused" },
};

/** The same for one that runs but doesn't answer, which is a `not-running` with a detail (`t3NotAnswering`). */
const T3_SILENT_BADGE: { tone: BadgeTone; label: string } = { tone: "warning", label: "Not answering" };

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
  const silent = t3NotAnswering(machine.t3);
  const badge = silent ? T3_SILENT_BADGE : T3_BADGES[machine.t3.state];
  if (shared) return { badge, text: shared, connect: false };
  const detail = machine.t3.detail ? asSentence(machine.t3.detail) : null;
  // T3 Code there is often only the desktop app's SSH environment, so point at that, not at an app on the machine.
  const where = `in T3 Code's environment for ${name}, under Settings → Sharing & access`;
  const texts: Record<MachineT3State, string> = {
    connected: `Threads of the tasks ${name} holds start in its own T3 Code.`,
    "read-only": `${detail ?? "This connection can only read threads."} Pair a link that allows “Operate tasks”.`,
    "not-connected": `${name} has no connection to its T3 Code yet. Create a pairing link ${where}, and paste it here.`,
    "not-running": silent
      ? `T3 Code is running on ${name} but isn't answering. Restart it there if this stays.`
      : `Start it on ${name} to connect it.`,
    // T3 Code's own sentence already says to pair again.
    error: `${detail ?? "T3 Code refused the connection."} Make one ${where}.`,
  };
  return { badge, text: texts[machine.t3.state], connect: true };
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

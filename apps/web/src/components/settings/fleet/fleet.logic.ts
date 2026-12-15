// Pure helpers for Settings › Integrations › Fleet: what a machine's closed row says, and the sentences in it.
import {
  BRAND,
  machineReadiness,
  type Machine,
  type MachineCloneUrl,
  type MachineProjectState,
  type MachineProjectT3,
  type MachineProjectView,
  type MachineRoute,
  type MachineT3State,
  type ProviderId,
  type ReadinessGroupView,
  type ReadinessRow,
} from "@repo/contracts";
import type { StatusTone } from "../settingsLayout";

export type BadgeTone = "success" | "warning" | "error" | "info";

export interface MachineSummary {
  tone: StatusTone;
  /** "Connected over SSH", "Can't be reached", … */
  text: string;
  /** What is wrong or going on, named on the closed row. */
  badges: Array<{ tone: BadgeTone; label: string }>;
  /** Whether the row opens by itself: the machine needs something from the user. */
  attention: boolean;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** "a", "a and b", "a, b and c". */
export const listWords = (words: readonly string[]): string =>
  words.length <= 1 ? (words[0] ?? "") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;

/** A check as a tile names it: short, since the tile lists every one that needs the user. */
const shortName = (row: ReadinessRow): string =>
  row.id === "ssh" ? "ssh login" : row.id.startsWith("push:") ? "git push" : row.name;

/** A tile's second line: what the group unlocks when it is ready, else what stands in its way. */
export function groupNeeds(group: ReadinessGroupView): string {
  if (group.state === "ready") return group.what;
  if (group.missing.length === 0) return "Can't tell yet";
  const names = [...new Set(group.missing.map(shortName))];
  return `${listWords(names)} ${group.missing.every((r) => r.state === "missing") ? "missing" : "to fix"}`;
}

/** Whether a route's URL is a Tailscale address (100.64.0.0/10) or MagicDNS name. */
function onTailnet(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return false;
  }
  const [a, b] = host.split(".").map(Number);
  return host.endsWith(".ts.net") || (a === 100 && b !== undefined && b >= 64 && b <= 127);
}

export function machineSummary(machine: Machine, providersInUse?: readonly ProviderId[]): MachineSummary {
  const route = machine.activeRoute === null ? undefined : machine.routes[machine.activeRoute];
  const via = route
    ? route.kind === "ssh"
      ? " over SSH"
      : route.kind === "socket"
        ? " over its own connection"
        : onTailnet(route.url)
          ? " over Tailscale"
          : " directly"
    : "";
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
    connected: ["success", `Connected${via}`],
    connecting: ["muted", "Connecting"],
    unreachable: ["danger", "Can't be reached"],
    "needs-update": ["warning", "Needs updating"],
    unpaired: ["warning", "Not paired"],
  };
  const [tone, text] = states[machine.connection];
  const runs = machine.runsInFlight ? ` · ${plural(machine.runsInFlight, "run")}` : "";
  return {
    tone,
    text: `${text}${runs}`,
    badges,
    attention:
      machine.connection === "unreachable" ||
      machine.connection === "needs-update" ||
      machine.connection === "unpaired" ||
      missing > 0 ||
      failingPushes > 0 ||
      update === "failed",
  };
}

/** `text` as a sentence to carry on from: one full stop at its end, whether or not it came with one. */
export const asSentence = (text: string): string => `${text.trim().replace(/[.!?]+$/, "")}.`;

/** "40s", "2m", "1m 20s": how long until `at`, from `now`; "a moment" once it is due. */
export function untilLabel(at: string | null, now: number): string {
  const seconds = at === null ? 0 : Math.round((Date.parse(at) - now) / 1000);
  if (!(seconds > 0)) return "a moment";
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest === 0 ? `${minutes}m` : `${minutes}m ${rest}s`;
}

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

/** `routes` with the one at `index` moved one place up (`-1`) or down (`1`); unchanged at either end. */
export function moveRoute(routes: readonly MachineRoute[], index: number, by: -1 | 1): MachineRoute[] {
  const to = index + by;
  const next = [...routes];
  const moved = next[index];
  const other = next[to];
  if (!moved || !other) return next;
  next[index] = other;
  next[to] = moved;
  return next;
}

/** A direct route from what was typed: a full URL, or a bare address given `http://`. Null when it is neither. */
export function directRouteFrom(typed: string): MachineRoute | null {
  const text = typed.trim();
  if (text === "") return null;
  try {
    const url = new URL(/^https?:\/\//i.test(text) ? text : `http://${text}`);
    return url.hostname ? { kind: "direct", url: url.origin } : null;
  } catch {
    return null;
  }
}

/** The name a machine added over SSH will get when none is typed: the host part of the destination. */
export const nameFromTarget = (target: string): string => target.trim().split("@").pop() ?? "";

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
    "not-running": `T3 Code isn't running on ${name}. Open its environment in the T3 Code app, or run “t3 service install” there to keep it running, then connect it here.`,
    // T3 Code's own sentence already says to pair again.
    error: `${detail ?? "T3 Code refused the connection."} Make one ${where}.`,
  };
  return { badge, text: texts[machine.t3.state], connect: true };
}

/** How long after a machine is first connected its row says what it can do yet. */
export const CONNECT_SUMMARY_MS = 24 * 60 * 60_000;

/**
 * Whether the row shows what a newly connected machine can and can't do yet: once it answered with its logins, within
 * a day of being connected, until the user dismisses it.
 */
export const showConnectSummary = (
  machine: Pick<Machine, "connection" | "logins" | "createdAt">,
  dismissed: boolean,
  now: number,
): boolean =>
  !dismissed &&
  machine.connection === "connected" &&
  machine.logins !== null &&
  now - Date.parse(machine.createdAt) < CONNECT_SUMMARY_MS;

/** A group's line in that summary: ready, what it still needs, or that it can't be told yet. */
export function connectLine(group: ReadinessGroupView): string {
  if (group.state === "ready") return "Ready.";
  if (group.missing.length === 0) return "Can't tell yet.";
  return `Needs ${listWords([...new Set(group.missing.map(shortName))])}.`;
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
export function checkoutLine(
  view: Pick<MachineProjectView, "state" | "path" | "clone">,
  machineName: string,
): { text: string | null; action: string | null } {
  if (view.clone?.state === "running") return { text: view.clone.progress ?? "Starting the clone…", action: null };
  switch (view.state) {
    case "ready":
      return { text: view.path, action: "Use another folder…" };
    case "missing":
      return { text: `${view.path ?? "The folder"} isn't there any more. Choose it again.`, action: "Set up again…" };
    case "not-set-up":
      return { text: `Tasks can't run on ${machineName} until you choose its folder.`, action: "Set up…" };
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

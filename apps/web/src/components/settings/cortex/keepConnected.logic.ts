import type { DesktopBridge, DesktopKeepConnected } from "@repo/contracts";

// Keep this computer connected when the app is closed, on this computer's own machine page in the desktop app
// (docs/features/desktop.md#when-the-app-is-closed).

/** The bridge's three methods, when the shell has them all: an older one has none. */
export function keepConnectedBridgeOf(bridge: DesktopBridge | null): {
  read: () => Promise<DesktopKeepConnected | null>;
  set: (on: boolean) => void;
  cancel: () => void;
} | null {
  if (!bridge?.getKeepConnected || !bridge.setKeepConnected || !bridge.cancelKeepConnected) return null;
  return {
    read: () => bridge.getKeepConnected!(),
    set: (on) => bridge.setKeepConnected!(on),
    cancel: () => bridge.cancelKeepConnected!(),
  };
}

export interface KeepConnectedView {
  checked: boolean;
  disabled: boolean;
  description: string;
  progress: { title: string; text: string; canCancel: boolean } | null;
  /** Why it can't be switched now. */
  refusal: string | null;
  failed: { title: string; text: string } | null;
  /** The command that keeps it on after a logout, while it isn't. */
  lingerCommand: string | null;
}

/** What has to finish first: the agents, as the tasks they work on, unless something else runs too. */
function waitingFor(work: number, agents: number): string {
  if (work === 0) return "Checking what is running here";
  if (agents < work) return "Changes when what is running here finishes";
  return agents === 1 ? "Changes when the running task finishes" : `Changes when the ${agents} running tasks finish`;
}

function progressOf({ change, cortexHere }: DesktopKeepConnected): KeepConnectedView["progress"] {
  if (!change) return null;
  switch (change.stage) {
    case "downloading":
      return {
        title: "Downloading the background service",
        text: "This computer works on meanwhile.",
        canCancel: true,
      };
    case "waiting":
      return {
        title: change.busy ? "Changes when Cortex has finished" : waitingFor(change.work, change.agents),
        text: [change.busy, "Nothing new starts on this computer until then."].filter(Boolean).join(" "),
        canCancel: true,
      };
    case "switching":
      return {
        title: change.to ? "Starting the background service" : "Stopping the background service",
        text: cortexHere
          ? "Cortex restarts. The board is back in a moment."
          : "This computer disconnects for a moment.",
        canCancel: false,
      };
  }
}

/** On a Mac the service is one of the user's desktop session. The page shows this in the app only, so on that computer. */
const WHILE_LOGGED_IN = "It runs while you are logged in to this Mac, and starts again at your next login.";

export function keepConnectedView(state: DesktopKeepConnected, onMac = false): KeepConnectedView {
  const { on, cortexHere, change, refusal, failed, lingerCommand } = state;
  return {
    // As it was asked for, at once.
    checked: change ? change.to : on,
    disabled: change !== null || refusal !== null,
    description: [
      cortexHere
        ? "This computer runs Cortex. A background service keeps all of it running, so your boards stay available to every device that uses them and tasks go on."
        : "A background service keeps it connected to Cortex, so tasks start and go on here without the app.",
      ...(onMac ? [WHILE_LOGGED_IN] : []),
    ].join(" "),
    progress: progressOf(state),
    refusal,
    failed: failed && {
      title:
        `It couldn't be turned ${failed.to ? "on" : "off"}, ` +
        (failed.stopped ? "and this computer's server isn't running" : "so nothing changed"),
      text: failed.stopped ? `${failed.why.replace(/[.\s]+$/, "")}. Quit the app and open it again.` : failed.why,
    },
    lingerCommand,
  };
}

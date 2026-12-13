import { BRAND, SERVER_LAUNCHER_NAME, type HostedRunnerStatus, type UpdateHostedRunnerInput } from "@repo/contracts";
import { formatRelativeTimeLabel } from "~/lib/timestampFormat";
import type { StatusTone } from "../settingsLayout";

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** The line under "Let other machines run tasks here": whether the runner runs, and for whom. */
export function hostedRunnerLine(status: HostedRunnerStatus): { tone: StatusTone; label: string; text: string } {
  if (status.state === "failed") {
    return { tone: "danger", label: "Couldn't start", text: status.error ?? "The runner couldn't start." };
  }
  if (status.state === "starting") return { tone: "muted", label: "Starting", text: "Starting…" };
  if (status.state === "off") {
    return { tone: "muted", label: "Off", text: "Off. Nothing listens for other boards." };
  }
  const where = `Listening on port ${status.port}${status.tailscaleUrl ? " and on the tailnet" : ""}`;
  if (!status.board) return { tone: "warning", label: "Not paired", text: `${where}. No board is paired yet.` };
  if (status.notConnected) {
    return {
      tone: "warning",
      label: "Not connected",
      text: `Not connected to ${status.board.name}: ${status.notConnected}`,
    };
  }
  const held = status.heldTasks > 0 ? `, holding ${plural(status.heldTasks, "task")}` : "";
  const runs = status.runsInFlight > 0 ? `, ${plural(status.runsInFlight, "run")} going` : "";
  return { tone: "success", label: "Running", text: `${where}. Runs tasks for ${status.board.name}${held}${runs}.` };
}

/** What the row says of the runner: whose it is, and so where it is switched. */
export function hostedRunnerDescription(status: HostedRunnerStatus): string {
  if (status.service) {
    return (
      "This machine's background service runs tasks for another board here, beside this board's own. Its tasks never " +
      `appear on this board. To switch it off, run “${SERVER_LAUNCHER_NAME} service runner off” in a terminal.`
    );
  }
  return (
    "Another board pairs with this machine and runs its tasks here, beside this board's own. Its tasks never appear on " +
    `this board. The runner updates with ${BRAND.name}, and its T3 Code threads use this board's T3 Code connection.`
  );
}

/** How the runner came to work for its board, under the board's name. */
export function hostedRunnerPairing(board: NonNullable<HostedRunnerStatus["board"]>): string {
  const how = board.pairedAt
    ? `Paired ${formatRelativeTimeLabel(board.pairedAt)}${
        board.lastUsedAt ? `, last heard from ${formatRelativeTimeLabel(board.lastUsedAt)}` : ""
      }.`
    : "This machine opens the connection to it.";
  return `${how} A machine works for one board; unpair it to pair another. What it holds stays here until that board takes it back.`;
}

/** The addresses to give the other board with a code: the tailnet's when there is one, then this machine's own. */
export function pairingAddresses(code: { url: string; tailscaleUrl: string | null }): Array<{
  label: string;
  url: string;
}> {
  return code.tailscaleUrl
    ? [
        { label: "Over Tailscale", url: code.tailscaleUrl },
        { label: "At the far end of an SSH tunnel to this machine", url: code.url },
      ]
    : [{ label: "At the far end of an SSH tunnel to this machine", url: code.url }];
}

/**
 * What to ask before a change that stops or restarts the runner while it has runs going, which ends them; null when
 * nothing would be cut short.
 */
export function runsWarning(
  status: HostedRunnerStatus,
  change: UpdateHostedRunnerInput,
): { text: string; action: string } | null {
  if (status.state !== "running" || status.runsInFlight === 0) return null;
  const stops = change.enabled === false;
  const restarts = change.bind !== undefined && change.bind !== status.bind;
  if (!stops && !restarts) return null;
  const runs = plural(status.runsInFlight, "run");
  const owner = status.board?.name ?? "the other board";
  return {
    text: `${runs} for ${owner} ${status.runsInFlight === 1 ? "is" : "are"} going here. ${
      stops ? "Stopping" : "Restarting"
    } the runner ends ${status.runsInFlight === 1 ? "it" : "them"}.`,
    action: stops ? "Stop anyway" : "Restart anyway",
  };
}

import { formatBytes } from "../attachments.ts";
import { DEFAULT_CORTEX_PORT } from "../desktop.ts";
import type {
  ServerMoveHostInfo,
  ServerMovePreview,
  ServerMoveRunnerView,
  ServerMoveSignInKind,
  ServerMoveStage,
  ServerMoveView,
} from "./serverMoves.ts";

// What a move of the server says of itself (docs/features/server-moves.md#from-the-owners-side): the board's pages and
// the command line say it in the same words.

export const NO_TAILSCALE_ON_WINDOWS =
  "Tailscale sign-in needs tailscale serve to reach the server on a socket, which it can't on Windows. Pick another sign-in.";

/** Whether the machine can't have Tailscale sign-in: tailscale serve has no socket to point at on Windows. */
export const noTailscaleOn = (host: Pick<ServerMoveHostInfo, "platform"> | null): boolean => host?.platform === "win32";

/** One argument to a POSIX shell, quoted only when it has to be: a folder may have a space or a quote in it. */
const shellArg = (text: string): string =>
  /^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`;

/** An https address on a tailnet, with or without the `https://`. */
const TAILNET_ADDRESS = /^(?:https:\/\/)?[^/@:?#]+\.ts\.net(?::\d+)?(?:[/?#]|$)/i;

/**
 * What the owner has to do on the machine before the move, for the sign-in they picked and the address they gave: a
 * command to run there, with the words around it, or only words. Tailscale sign-in believes the login serve names only
 * on the new Cortex's own socket, so serve points there; any other sign-in at a tailnet address is served at its port.
 */
export function beforeTheMove(
  kind: ServerMoveSignInKind,
  host: Pick<ServerMoveHostInfo, "port" | "serveSocket" | "platform"> | null,
  address: string,
): { before: string; command: string | null; after: string } {
  const port = host?.port ?? DEFAULT_CORTEX_PORT;
  if (kind === "tailscale") {
    if (noTailscaleOn(host)) return { before: NO_TAILSCALE_ON_WINDOWS, command: null, after: "" };
    // A runner from before it said where its socket is gets the path to fill in. The machine sends the path, so it goes
    // in as one quoted argument: nothing in it runs when the owner pastes the command.
    const socket = host?.serveSocket;
    return {
      before: "On that machine, run ",
      command: `tailscale serve --bg ${socket ? shellArg(`unix:${socket}`) : "unix:<its Cortex data folder>/serve/tailscale.sock"}`,
      after: " so your tailnet reaches it, and Tailscale says who you are.",
    };
  }
  if (TAILNET_ADDRESS.test(address.trim())) {
    return {
      before: "On that machine, run ",
      command: `tailscale serve --bg ${port}`,
      after: " so your tailnet reaches it.",
    };
  }
  return {
    before: `On that machine, put Caddy, or a proxy that sends the same headers, with https at that address in front of port ${port}.`,
    command: null,
    after: "",
  };
}

const PLATFORMS: Record<string, string> = { linux: "Linux", darwin: "macOS", win32: "Windows" };

/** A machine's platform as people write it. */
export const platformName = (platform: string): string => PLATFORMS[platform] ?? platform;

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en")} ${n === 1 ? one : many}`;

/** "2 boards, 140 tasks, 3 devices, 1 machine, 12 images". */
export function serverCounts({ counts }: Pick<ServerMovePreview, "counts">): string {
  const parts = [
    plural(counts.boards, "board"),
    plural(counts.tasks, "task"),
    plural(counts.devices, "device"),
    plural(counts.machines, "machine"),
  ];
  if (counts.images > 0) parts.push(plural(counts.images, "image"));
  return parts.join(", ");
}

const UNDER_WAY: Partial<Record<ServerMoveStage, string>> = {
  checking: "Checking both sides",
  starting: "Starting a Cortex on the machine",
  archiving: "Archiving every board here",
  building: "Building the copy on the new host",
  switching: "The new host is starting on the copy",
  confirming: "Handing over to the new host",
  "rolling-back": "Rolling back to this server",
};

type Standing = Pick<ServerMoveView, "stage" | "progress" | "readOnly" | "to">;

/** ", 120 of 2,343 (12.0 MB of 257.0 MB)", or nothing before the first count. */
const copied = ({ progress }: Pick<ServerMoveView, "progress">): string =>
  progress && progress.total > 0
    ? `, ${progress.done.toLocaleString("en")} of ${progress.total.toLocaleString("en")} (${formatBytes(progress.bytes)} of ${formatBytes(progress.totalBytes)})`
    : "";

/** One line for where a move stands. */
export function stageLine(move: Standing): string {
  switch (move.stage) {
    case "allowing":
      return `Waiting for you to allow it on ${move.to}`;
    case "images":
      return `Copying images${copied(move)}`;
    case "on-hold":
      return "The images are copied, and something is at work here. Your boards stay open until you try again";
    case "copying":
      return `Copying the databases and what is new${copied(move)}`;
    case "verifying":
      return "Moved: check it works there, then finish or roll back";
    case "waiting":
      return "The new host can't be reached, so it is asked again";
    case "done":
      return "Moved";
    case "rolled-back":
      return "Rolled back: the server is here again";
    case "failed":
      return "The move didn't finish";
    case "cancelled":
      return "Cancelled";
    default:
      return UNDER_WAY[move.stage] ?? move.stage;
  }
}

/** What the owner can do here meanwhile, after where the move stands. */
function meanwhile({ stage, readOnly }: Pick<ServerMoveView, "stage" | "readOnly">): string {
  if (stage === "allowing" || stage === "on-hold") return "";
  if (!readOnly) return " You can keep working.";
  return stage === "copying"
    ? " Boards are read-only while the rest is copied."
    : " Your boards are read-only until it's done.";
}

/** The Cortex page's line about a move: what it is, and where it stands. */
export function moveHeadline(move: Standing): { title: string; line: string } {
  const { stage, to } = move;
  switch (stage) {
    case "verifying":
      return {
        title: `Cortex runs on ${to} now`,
        line: "Check that your boards are there, then finish. Until then you can go back.",
      };
    case "rolling-back":
      return { title: "Bringing Cortex back here", line: `${stageLine(move)}.` };
    case "done":
      return { title: `Cortex moved to ${to}`, line: "The copy here is archived and read-only." };
    case "rolled-back":
      return { title: "Cortex is here again", line: "Every board is on, as it was." };
    case "failed":
      return { title: `The move to ${to} didn't finish`, line: "Every board here is on, as it was." };
    case "cancelled":
      return { title: `The move to ${to} was cancelled`, line: "Every board here is on, as it was." };
    case "on-hold":
      return { title: `The move to ${to} is on hold`, line: `${stageLine(move)}.` };
    default:
      return { title: `Moving Cortex to ${to}`, line: `${stageLine(move)}.${meanwhile(move)}` };
  }
}

/** "nuc", "nuc and pi", "nuc, pi and laptop". */
export const namesOf = (names: string[], type: "conjunction" | "disjunction" = "conjunction"): string =>
  new Intl.ListFormat("en", { type }).format(names);

/** A machine's line under Machines, after its name. A machine that wasn't connected says so in its own words:
 * its error names the machine again ("pi isn't connected."). */
export function runnerLine(runner: Pick<ServerMoveRunnerView, "state" | "why" | "connected">): string {
  if (runner.connected) return "connected there";
  if (runner.state === "moved") return "took the new address, not connected yet";
  if (runner.state === "unreached") return "wasn't connected";
  if (!runner.why) return "didn't take the new address";
  return `didn't take the new address: ${runner.why.charAt(0).toLowerCase()}${runner.why.slice(1)}`;
}

/** What still needs the owner's eye before they finish: runners that didn't connect, and their own sign-in there. */
export function verifyProblems(move: Pick<ServerMoveView, "runners" | "ownerSignedIn">): string[] {
  const problems: string[] = [];
  const away = move.runners.filter((r) => !r.connected);
  if (away.length > 0) {
    problems.push(
      `${namesOf(away.map((r) => r.name))} ${away.length === 1 ? "hasn't" : "haven't"} connected to the new host yet.`,
    );
  }
  if (!move.ownerSignedIn) problems.push("You haven't signed in on the new host yet.");
  return problems;
}

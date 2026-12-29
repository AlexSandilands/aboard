import {
  DEFAULT_CORTEX_PORT,
  formatBytes,
  isServerMoveOver,
  type ServerMoveHostInfo,
  type ServerMoveMachine,
  type ServerMovePreview,
  type ServerMoveSignIn,
  type ServerMoveSignInKind,
  type ServerMoveStage,
  type ServerMoveRunnerView,
  type ServerMoveView,
} from "@repo/contracts";
import { currentAnswer } from "~/lib/request.logic";

// The server move's words and choices (docs/features/server-moves.md#from-the-owners-side). Pure, so they're tested.

/** The ways the new host can let its owner in. `local` is never offered: it only ever comes back by Move back. */
export type NewSignInKind = Exclude<ServerMoveSignInKind, "local">;

export const SIGN_IN_LABELS: Record<NewSignInKind, string> = {
  tailscale: "Tailscale",
  passkey: "Passkey",
  oidc: "OpenID Connect",
  workos: "WorkOS",
};

/** What the sign-in part of the wizard holds, before it is checked. */
export interface SignInForm {
  kind: NewSignInKind;
  publicUrl: string;
  ownerEmail: string;
  oidcIssuer: string;
  oidcClientId: string;
  oidcClientSecret: string;
  workosApiKey: string;
  workosClientId: string;
}

/**
 * Where the wizard starts for a machine: a passkey, at its tailnet name when it is on the owner's tailnet, which needs no
 * address or proxy of the owner's own. Never Tailscale sign-in by itself: the machine runs agents, and a passkey is the
 * one sign-in that rests on nothing else running there.
 */
export function defaultSignIn(host: Pick<ServerMoveHostInfo, "tailnetName"> | null): SignInForm {
  const tailnet = host?.tailnetName ?? null;
  return {
    kind: "passkey",
    publicUrl: tailnet ? `https://${tailnet}` : "",
    ownerEmail: "",
    oidcIssuer: "",
    oidcClientId: "",
    oidcClientSecret: "",
    workosApiKey: "",
    workosClientId: "",
  };
}

/** The address as an https origin, or why it isn't one. */
export function httpsAddress(typed: string): { url: string } | { problem: string } {
  const text = typed.trim();
  if (!text) return { problem: "Enter the address browsers will open it at." };
  let parsed: URL;
  try {
    parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return { problem: "That isn't an address." };
  }
  if (parsed.protocol !== "https:") return { problem: "Use an https:// address." };
  return { url: parsed.origin };
}

const EMAIL = /^[^\s@]+@[^\s@]+$/;

const NO_TAILSCALE_ON_WINDOWS =
  "Tailscale sign-in needs tailscale serve to reach the server on a socket, which it can't on Windows. Pick another sign-in.";

/** Whether the machine can't have Tailscale sign-in: tailscale serve has no socket to point at on Windows. */
export const noTailscaleOn = (host: Pick<ServerMoveHostInfo, "platform"> | null): boolean => host?.platform === "win32";

/** One argument to a POSIX shell, quoted only when it has to be: a folder may have a space or a quote in it. */
const shellArg = (text: string): string =>
  /^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`;

/** The sign-in to send, or the first thing missing from the form, or why `host` can't have it. */
export function signInOf(
  form: SignInForm,
  host: Pick<ServerMoveHostInfo, "platform"> | null = null,
): { signIn: ServerMoveSignIn } | { problem: string } {
  if (form.kind === "tailscale" && noTailscaleOn(host)) return { problem: NO_TAILSCALE_ON_WINDOWS };
  const address = httpsAddress(form.publicUrl);
  if ("problem" in address) return address;
  const email = form.ownerEmail.trim();
  if (form.kind !== "passkey" && !EMAIL.test(email)) return { problem: "Enter the email you sign in with." };
  const base = { kind: form.kind, publicUrl: address.url, ownerEmail: form.kind === "passkey" ? "" : email };
  if (form.kind === "oidc") {
    const oidc = {
      issuer: form.oidcIssuer.trim(),
      clientId: form.oidcClientId.trim(),
      clientSecret: form.oidcClientSecret.trim(),
    };
    if (!oidc.issuer.startsWith("https://")) return { problem: "Enter the issuer's https:// address." };
    if (!oidc.clientId || !oidc.clientSecret) return { problem: "Enter the client id and secret." };
    return { signIn: { ...base, oidc, workos: null } };
  }
  if (form.kind === "workos") {
    const workos = { apiKey: form.workosApiKey.trim(), clientId: form.workosClientId.trim() };
    if (!workos.apiKey || !workos.clientId) return { problem: "Enter the API key and client id." };
    return { signIn: { ...base, oidc: null, workos } };
  }
  return { signIn: { ...base, oidc: null, workos: null } };
}

/**
 * What the owner has to do on the machine before the move, for the sign-in they picked and the address they gave: a
 * command to run there, with the words around it, or only words. Tailscale sign-in believes the login serve names only
 * on the new Cortex's own socket, so serve points there; any other sign-in at a tailnet address is served at its port.
 */
export function beforeTheMove(
  kind: NewSignInKind,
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
  if (URL.parse(httpsAddressOrNull(address) ?? "")?.hostname.endsWith(".ts.net")) {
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

const httpsAddressOrNull = (typed: string): string | null => {
  const address = httpsAddress(typed);
  return "url" in address ? address.url : null;
};

const PLATFORMS: Record<string, string> = { linux: "Linux", darwin: "macOS", win32: "Windows" };

/** A machine's platform as people write it. */
export const platformName = (platform: string): string => PLATFORMS[platform] ?? platform;

/** The machines that can take the server now, first, then the rest with why not. */
export function machineChoices(preview: Pick<ServerMovePreview, "machines">): ServerMoveMachine[] {
  return [...preview.machines].sort((a, b) => Number(a.why !== null) - Number(b.why !== null));
}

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

/** The fraction copied of the part under way, for a progress bar; null while there is nothing to measure. */
export function moveFraction({ stage, progress }: Pick<ServerMoveView, "stage" | "progress">): number | null {
  if ((stage !== "images" && stage !== "copying") || !progress || progress.totalBytes === 0) return null;
  return Math.min(1, progress.bytes / progress.totalBytes);
}

export interface ServerMoveActions {
  retry: boolean;
  cancel: boolean;
  finish: boolean;
  rollback: boolean;
  dismiss: boolean;
}

const BEFORE_THE_SWITCH: ReadonlySet<ServerMoveStage> = new Set([
  "allowing",
  "checking",
  "starting",
  "images",
  "on-hold",
  "archiving",
  "copying",
  "building",
]);

/**
 * What the owner can do with a move now. Until the new host starts on the copy it can be cancelled; after, only finished
 * or rolled back. Waiting may be either side of the switch, so it offers Cancel; past the switch the server takes the
 * boards back only once the new host has been quiet for five minutes, and refuses with why before that.
 */
export function moveActions(move: Pick<ServerMoveView, "stage">): ServerMoveActions {
  return {
    retry: move.stage === "waiting" || move.stage === "on-hold" || move.stage === "rolling-back",
    // Rolling back, it ends here once the new host has stopped answering; the server refuses while it answers.
    cancel: BEFORE_THE_SWITCH.has(move.stage) || move.stage === "waiting" || move.stage === "rolling-back",
    finish: move.stage === "verifying",
    rollback: move.stage === "verifying",
    dismiss: isServerMoveOver(move.stage) && move.stage !== "done",
  };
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

/** "Wed 23 Dec", in the browser's own way of writing a date. */
export function dayOf(iso: string, locale?: string): string {
  return new Date(iso).toLocaleDateString(locale, { weekday: "short", day: "numeric", month: "short" });
}

interface Read<T> {
  data: T | undefined;
  error: unknown;
  isFetching: boolean;
}

/**
 * Why a move can't start now, or null when it can. Work under way here is no reason: it counts once the images are copied,
 * as the boards go read-only (`on-hold`), and the server refuses it itself for a new Cortex too old for that. The preview and where a move stands must both be fresh answers, as
 * a cached one outlives a failed read, and a second start cancels a move that is under way.
 */
export function startBlock(
  preview: Read<unknown>,
  current: Read<{ move: unknown; movedTo: unknown }>,
): "preview" | "current" | "moving" | null {
  if (!currentAnswer(preview) || !preview.data) return "preview";
  if (!currentAnswer(current) || !current.data) return "current";
  return current.data.move || current.data.movedTo ? "moving" : null;
}

/**
 * Starts a move only once `check`, a fresh read of where a move stands, finds none. Idle isn't polled, so another
 * window's move may have started since the dialog read it; a failed read isn't "none" either.
 */
export async function startChecked(
  check: () => Promise<{ data: { move: unknown; movedTo: unknown } | undefined; error: unknown }>,
  start: () => void,
  live: () => boolean = () => true,
): Promise<"started" | "moving" | "failed" | "dropped"> {
  const fresh = await check();
  // The dialog was closed, or what it would start changed, while the read was out: nothing is posted.
  if (!live()) return "dropped";
  if (fresh.error || !fresh.data) return "failed";
  if (fresh.data.move || fresh.data.movedTo) return "moving";
  start();
  return "started";
}

/**
 * The dialog's start attempts: `next` hands one out, live until another is handed out or `drop` (Cancel, Escape, an
 * edit, the dialog going away) ends it.
 */
export function startGate(): { next: () => () => boolean; drop: () => void } {
  let current = 0;
  return {
    next: () => {
      const mine = ++current;
      return () => mine === current;
    },
    drop: () => {
      current += 1;
    },
  };
}

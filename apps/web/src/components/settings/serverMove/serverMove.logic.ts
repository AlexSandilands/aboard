import {
  isServerMoveOver,
  NO_TAILSCALE_ON_WINDOWS,
  noTailscaleOn,
  type ServerMoveHostInfo,
  type ServerMoveMachine,
  type ServerMovePreview,
  type ServerMoveSignIn,
  type ServerMoveSignInKind,
  type ServerMoveStage,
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

/** The machines that can take the server now, first, then the rest with why not. */
export function machineChoices(preview: Pick<ServerMovePreview, "machines">): ServerMoveMachine[] {
  return [...preview.machines].sort((a, b) => Number(a.why !== null) - Number(b.why !== null));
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

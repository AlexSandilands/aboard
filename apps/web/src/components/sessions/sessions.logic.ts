import {
  AGENT_HARNESSES,
  canFork,
  isSailSessionName,
  type AgentSessionSnapshot,
  type AgentSessionStatus,
  type TaskLink,
} from "@repo/contracts";
import { formatRelativeTimeLabel } from "~/lib/timestampFormat";
import { STATUS_LOOK, type StatusLook } from "./statusLook.logic";

export type SessionLink = Extract<TaskLink, { kind: "agent_session" }>;

/** " 5m ago" for a Sail session that has ended; nothing when we don't know when. */
const endedAgo = (snapshot: AgentSessionSnapshot | null): string => {
  const ago = snapshot?.endedAt ? formatRelativeTimeLabel(snapshot.endedAt) : "";
  return ago ? ` ${ago}` : "";
};

/** Live status of a linked session. Unknown and not-yet-read show as "Status unknown". */
export function sessionStatusLook(snapshot: AgentSessionSnapshot | null): StatusLook {
  const status: AgentSessionStatus = snapshot?.status ?? "unknown";
  switch (status) {
    case "busy":
      return { label: "Working", ...STATUS_LOOK.working };
    case "idle":
      return { label: "Idle", ...STATUS_LOOK.quiet };
    case "input":
      return { label: "Waiting for input", ...STATUS_LOOK.needsUser };
    case "approval":
      return { label: "Waiting for approval", ...STATUS_LOOK.needsUser };
    // All Copilot says, and Codex when its log can't be read: it is open, and may be at work or not.
    case "running":
      return { label: "Open", ...STATUS_LOOK.quiet };
    case "not_running":
      return { label: "Not running", ...STATUS_LOOK.quiet };
    case "finished":
      return { label: `Finished${endedAgo(snapshot)}`, ...STATUS_LOOK.done };
    case "failed":
      return { label: `Failed${endedAgo(snapshot)}`, ...STATUS_LOOK.failed };
    case "unknown":
      return { label: "Status unknown", ...STATUS_LOOK.unknown };
  }
}

/** Not running now: stopped, or a Sail run that has ended. */
export const isSettledSession = (snapshot: AgentSessionSnapshot | null): boolean =>
  snapshot?.status === "not_running" || snapshot?.status === "finished" || snapshot?.status === "failed";

/**
 * A session Sail ran. Its snapshot comes from the run (finished, failed) once it ends, and while it works the
 * run names it with `sailSessionName`, which the runner and this share.
 */
export const isSailSession = (link: SessionLink): boolean =>
  link.snapshot?.status === "finished" || link.snapshot?.status === "failed" || isSailSessionName(link.label);

/** The last folder of a path, for a compact row; the full path goes in its tooltip. */
export function folderName(cwd: string): string {
  return (
    cwd
      .replace(/[\\/]+$/, "")
      .split(/[\\/]/)
      .at(-1) || cwd
  );
}

/** A machine label's text: "on Engine", or "on Engine · aboard" with the folder it works in there. */
export function machineLabelText(name: string, folder?: string | null): string {
  return folder ? `on ${name} · ${folderName(folder)}` : `on ${name}`;
}

/** What the session is called: the label it was linked with, else the title its harness keeps for it. */
export function sessionName(link: SessionLink): string | null {
  return link.label?.trim() || link.snapshot?.title?.trim() || null;
}

/** The session's name, or "Claude Code session in aboard" when it has none. */
export function sessionTitle(link: SessionLink): string {
  return sessionName(link) ?? `${AGENT_HARNESSES[link.ref.harness].label} session in ${folderName(link.ref.cwd)}`;
}

export interface SessionWarning {
  title: string;
  body: string;
  /** Fork is offered (and recommended) only where the harness can fork. */
  canFork: boolean;
  /** Offer to open the task's T3 thread: the session runs inside an app and the task has a thread. */
  offerThread: boolean;
}

/** What the "already running" dialog says for a session the server refused to reopen. */
export function sessionWarning(
  link: SessionLink,
  snapshot: AgentSessionSnapshot | null,
  opts: { hasThread: boolean },
): SessionWarning {
  const harness = AGENT_HARNESSES[link.ref.harness].label;
  const fork = canFork(link.ref.harness);
  const where = snapshot?.inApp ? "inside T3 Code" : "in another window";
  const busy = snapshot?.status === "busy" ? " and working right now" : "";
  const body = [
    `This ${harness} session is still running ${where}${busy}. Opening it again runs it twice on one history, and the two can overwrite each other.`,
    fork ? "Fork it to continue from here in a new session instead." : null,
  ]
    .filter(Boolean)
    .join(" ");
  return {
    title: "Session already running",
    body,
    canFork: fork,
    offerThread: Boolean(snapshot?.inApp) && opts.hasThread,
  };
}

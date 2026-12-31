// Whether an open board still hears from its server (docs/features/live-sync.md#offline).

import type { BoardList } from "@repo/contracts";

/**
 * How long live updates may be gone, with the page on screen, before the board says so. A proxy ending a long request, a
 * restart during an update, or a phone changing networks is over sooner, and a banner that flashes by would only startle.
 */
export const OFFLINE_GRACE_MS = 8_000;

const CONNECT_TIMEOUT_MS = 10_000;
const SHORT_CONNECT_TIMEOUT_MS = 3_000;

/**
 * How long an attempt to open the stream may go without its `ready` before another is made. `downFor` is how long ago
 * the stream was lost, null when it never was. The limit is short while another attempt still fits in the grace after
 * it, and long from then on, for a server that is slow to answer.
 */
export const connectTimeout = (downFor: number | null): number =>
  downFor !== null && downFor + SHORT_CONNECT_TIMEOUT_MS < OFFLINE_GRACE_MS
    ? SHORT_CONNECT_TIMEOUT_MS
    : CONNECT_TIMEOUT_MS;

/**
 * Longer than the 25 seconds between the server's pings: a page shown again after hearing nothing for this long doesn't
 * trust its stream, and a stream that comes back after it has everything read again.
 */
export const QUIET_MS = 30_000;

/** The server pings every 25 seconds, so a stream this quiet is dead even when the browser hasn't noticed. */
export const SILENCE_MS = 60_000;

const RECONNECT_BASE_MS = 500;
const GRACE_RECONNECT_MAX_MS = 1_000;
const RECONNECT_MAX_MS = 5_000;
const backoff = (times: number, max: number): number => Math.min(RECONNECT_BASE_MS * 2 ** times, max);

/**
 * Delay before the next attempt to open the stream after one that failed; doubles per failure up to the cap. The cap is
 * low while the grace runs (`downFor` is how long ago the stream was lost), so a server that is back within it is found.
 */
export const reconnectDelay = (failures: number, downFor: number): number =>
  backoff(failures, downFor < OFFLINE_GRACE_MS ? GRACE_RECONNECT_MAX_MS : RECONNECT_MAX_MS);

/** A stream lost sooner than this after it opened was a short one: about as if the server ended it at once. */
export const STEADY_MS = 500;

/**
 * Delay before reopening a stream that was open. It grows with each short one before it, so a server that accepts
 * streams and ends them at once isn't asked twice a second for ever. The cap is low because containers that start one
 * after another can make short streams too: a longer delay would leave too few attempts in the grace.
 */
const REOPEN_MAX_MS = 2_000;
export const reopenDelay = (shortStreams: number): number => backoff(shortStreams, REOPEN_MAX_MS);

/**
 * `opening`: there is no board yet, nor a connection. `live`: the board is there, and its updates come in or are about
 * to. `dropped`: they stopped, and may be back in a moment. `offline`: they are gone; the board is read-only.
 */
export type ConnectionPhase = "opening" | "live" | "dropped" | "offline";

/**
 * `shown`: the board was read, which can be before the stream first opens. `ready`: the stream is open. `lost`: it ended or went quiet. `grace-over`: it has been
 * gone for OFFLINE_GRACE_MS.
 */
export type ConnectionEvent = "shown" | "ready" | "lost" | "grace-over";

export function nextPhase(phase: ConnectionPhase, event: ConnectionEvent): ConnectionPhase {
  if (event === "ready") return "live";
  // A page that never got its board shows its own loading and error states.
  if (phase === "opening") return event === "shown" ? "live" : "opening";
  switch (event) {
    case "shown":
      return phase;
    case "lost":
      return phase === "live" ? "dropped" : phase;
    case "grace-over":
      return phase === "dropped" ? "offline" : phase;
  }
}

/** What an edit made while offline answers: it was never sent. */
export const OFFLINE_MESSAGE = "This board is offline, so nothing was saved. Try again once it has reconnected.";

/** Whether this device can manage Cortex: `reading` until the server has said, `unread` when it couldn't be asked. */
export type ManageState = "yes" | "no" | "reading" | "unread";

/**
 * An answer that was read stays the answer while a later read fails. With none, a failure stays one while it is tried
 * again (the query itself is then as if never read), so what says so and its Try again don't go away under the pointer.
 */
export function manageState({
  data,
  errorUpdateCount,
}: {
  data: { canManage: boolean } | undefined;
  errorUpdateCount: number;
}): ManageState {
  if (data) return data.canManage ? "yes" : "no";
  return errorUpdateCount > 0 ? "unread" : "reading";
}

/**
 * What `EditingControls` does with what it wraps: `hidden` only for a pure edit action (`hideWhenArchived`) on an
 * archived board, which never takes an edit again; otherwise it stays on screen, `disabled` while the board takes no
 * edits, so what only reads (a title, a status, a settings page) is still there. `needsManage` is for what only a device
 * that can manage Cortex changes, and is off until the server has said that this one can.
 */
export function editingControlsState(
  board: { archived: boolean; offline: boolean; canManage?: boolean | undefined },
  {
    ofServer = false,
    hideWhenArchived = false,
    needsManage = false,
  }: { ofServer?: boolean; hideWhenArchived?: boolean; needsManage?: boolean } = {},
): "enabled" | "disabled" | "hidden" {
  if (needsManage && board.canManage !== true) return "disabled";
  if (ofServer) return board.offline ? "disabled" : "enabled";
  if (board.archived && hideWhenArchived) return "hidden";
  return board.archived || board.offline ? "disabled" : "enabled";
}

/** Whether the board this page shows takes writes: only an open one does (an archived or failed board refuses them). */
export function currentBoardTakesWrites(list: Pick<BoardList, "current" | "boards"> | undefined): boolean {
  return list?.boards.find(({ id }) => id === list.current)?.state === "open";
}

/** The task whose notifications opening it answers: none until the boards list says this board is open to writes. */
export function taskToMarkRead(
  taskId: string | null,
  list: Pick<BoardList, "current" | "boards"> | undefined,
): string | null {
  return taskId && currentBoardTakesWrites(list) ? taskId : null;
}

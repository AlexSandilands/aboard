import {
  attachmentUrl,
  BOARDS_PATH,
  storageKey,
  type ApiErrorBody,
  type ApiErrorCode,
  type BoardList,
  type TaskAttachment,
} from "@repo/contracts";
import { OFFLINE_MESSAGE } from "~/state/connection.logic";
import { isOffline } from "~/state/connection";
import { boardKnown, hasBoard, pinBoard, toBoard } from "./boardAddress";
import { needsSignIn, signInUrl } from "./signIn.logic";

export class ApiError extends Error {
  constructor(
    readonly code: ApiErrorCode,
    message: string,
    readonly status: number,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

const TOKEN_KEY = storageKey("token");

/**
 * Token mode (server started with the `TOKEN` env var, see `brandEnv`): open the UI at `/#token=<token>`. The token is
 * moved into sessionStorage and the hash stripped so it doesn't linger in the address bar.
 * Call once before rendering.
 */
export function captureTokenFromHash(): void {
  const match = /^#token=(.+)$/.exec(window.location.hash);
  if (!match) return;
  sessionStorage.setItem(TOKEN_KEY, decodeURIComponent(match[1]!));
  history.replaceState(history.state, "", window.location.pathname + window.location.search);
}

function authToken(): string | null {
  return sessionStorage.getItem(TOKEN_KEY);
}

/** The SSE stream URL; EventSource can't send headers, so the token rides in the query. */
export function eventsUrl(): string {
  const token = authToken();
  return toBoard(token ? `/events?token=${encodeURIComponent(token)}` : "/events");
}

/** Where an `<img>` loads an attachment from; it can't send a header, so the token rides in the query. */
export function attachmentSrc(id: string): string {
  const token = authToken();
  return toBoard(token ? `${attachmentUrl(id)}?token=${encodeURIComponent(token)}` : attachmentUrl(id));
}

let pinning: Promise<void> | null = null;
let listing: Promise<BoardList> | null = null;

/**
 * The board list for a page that doesn't know its board yet, or has none, once at a time: the page's own read of it and `boardReady`
 * share it, and the first answer names the page's board.
 */
function listBoards(): Promise<BoardList> {
  // At the address without a board, whatever the page's names: nothing answers a program under a name.
  listing ??= send<BoardList>(BOARDS_PATH, "GET", {}, BOARDS_PATH).then(
    (list) => {
      listing = null;
      pinBoard(list);
      return list;
    },
    (error: unknown) => {
      listing = null;
      throw error;
    },
  );
  return listing;
}

/**
 * Settles once requests know their board. At an address without one the server answers for its default board, which
 * archiving this one changes, and one with a board's name says no id, so nothing is sent until the server has said which board the page opened on: reads, writes,
 * uploads and the event stream alike. One question at a time; a failed one is asked again by the next request.
 */
export function boardReady(): Promise<void> {
  if (boardKnown()) return Promise.resolve();
  pinning ??= listBoards().then(
    () => undefined,
    (error: unknown) => {
      pinning = null;
      throw error;
    },
  );
  return pinning;
}

/** Refuses an edit while the board is offline, rather than leave it to a request that can't arrive. */
function assertOnline(): void {
  if (isOffline()) throw new ApiError("CONFLICT", OFFLINE_MESSAGE, 0);
}

/** Takes the browser to the server's sign-in when its session is over. The request still fails as it would. */
function signInIfNeeded(status: number): void {
  if (needsSignIn(status)) window.location.assign(signInUrl(window.location));
}

/** Uploads an image (the body is the file itself). `taskId` is null in the new-task box, whose task isn't created yet. */
export async function uploadAttachment(file: Blob, filename: string, taskId: string | null): Promise<TaskAttachment> {
  assertOnline();
  await boardReady();
  const token = authToken();
  const query = new URLSearchParams({ filename, ...(taskId ? { taskId } : {}) });
  const res = await fetch(toBoard(`/api/attachments?${query}`), {
    method: "POST",
    headers: { "content-type": file.type, ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: file,
  });
  const json = (await res.json().catch(() => null)) as unknown;
  if (!res.ok) {
    signInIfNeeded(res.status);
    const err = (json as ApiErrorBody | null)?.error;
    throw new ApiError(
      err?.code ?? "INTERNAL",
      err?.message ?? `Upload failed (${res.status})`,
      res.status,
      err?.details,
    );
  }
  return json as TaskAttachment;
}

/** JSON fetch against this board. Throws ApiError with the server's error code. */
export async function api<T>(
  path: string,
  init?: { method?: string; body?: unknown; signal?: AbortSignal },
): Promise<T> {
  const method = init?.method ?? (init?.body === undefined ? "GET" : "POST");
  if (method !== "GET") assertOnline();
  // Reading the board list needs no board: it is how the page learns its own. Anything else waits for that.
  if (path === BOARDS_PATH && method === "GET" && !hasBoard()) return listBoards() as Promise<T>;
  await boardReady();
  return send<T>(path, method, init);
}

async function send<T>(
  path: string,
  method: string,
  init?: { body?: unknown; signal?: AbortSignal },
  url = toBoard(path),
): Promise<T> {
  const token = authToken();
  const headers: Record<string, string> = {};
  if (init?.body !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(url, {
    method,
    headers,
    body: init?.body === undefined ? undefined : JSON.stringify(init.body),
    signal: init?.signal,
  });
  if (res.status === 204) return undefined as T;
  const json = (await res.json().catch(() => null)) as unknown;
  if (!res.ok) {
    signInIfNeeded(res.status);
    const err = (json as ApiErrorBody | null)?.error;
    throw new ApiError(
      err?.code ?? "INTERNAL",
      err?.message ?? `Request failed (${res.status})`,
      res.status,
      err?.details,
    );
  }
  return json as T;
}

/** Sends bytes as they are (a part of a file being uploaded) and reads JSON back, as `api` does. */
export async function apiBytes<T>(
  path: string,
  body: Blob,
  init?: { method?: string; signal?: AbortSignal },
): Promise<T> {
  assertOnline();
  await boardReady();
  const token = authToken();
  const res = await fetch(toBoard(path), {
    method: init?.method ?? "PUT",
    headers: { "content-type": "application/octet-stream", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body,
    signal: init?.signal,
  });
  const json = (await res.json().catch(() => null)) as unknown;
  if (!res.ok) {
    signInIfNeeded(res.status);
    const err = (json as ApiErrorBody | null)?.error;
    throw new ApiError(
      err?.code ?? "INTERNAL",
      err?.message ?? `Upload failed (${res.status})`,
      res.status,
      err?.details,
    );
  }
  return json as T;
}

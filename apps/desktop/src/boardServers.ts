import { SESSION_PATH, SessionInfo, BOARDS_PATH, parseCortexAddress, type DesktopBoardList } from "@repo/contracts";
import { healthVerdict, listedBoards, notACortex } from "./boards.logic.ts";

// Asking Cortex what it holds (docs/features/desktop.md#boards-on-a-cortex). `fetch` is given: Cortex's sends the app's
// own session cookie, and never a token of this computer's.

export type ServerFetch = (url: string, init?: RequestInit) => Promise<Response>;

const TIMEOUT_MS = 8000;

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const nothingAnswered = (origin: string, error: unknown) => `Nothing answered at ${origin} (${messageOf(error)}).`;

/** Whether an address the user typed is a Cortex that answers. The origin to keep, or why not. */
export async function checkCortexAddress(
  typed: string,
  fetch: ServerFetch,
): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
  const parsed = parseCortexAddress(typed);
  if ("error" in parsed) return { ok: false, error: parsed.error };
  const health = await reachCortex(parsed.url, fetch);
  return health.ok ? { ok: true, url: parsed.url } : { ok: false, error: health.error };
}

/** Asks Cortex's `/api/health`, which needs no credential: whether it answers, and as a Cortex. */
async function reachCortex(origin: string, fetch: ServerFetch): Promise<{ ok: true } | { ok: false; error: string }> {
  let body: unknown;
  try {
    const response = await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    body = await response.json().catch(() => null);
  } catch (error) {
    return { ok: false, error: nothingAnswered(origin, error) };
  }
  const problem = notACortex(healthVerdict(body));
  return problem ? { ok: false, error: problem } : { ok: true };
}

/** Whether the app's session cookie still opens Cortex. */
export async function cortexSignedIn(origin: string, fetch: ServerFetch): Promise<"yes" | "no" | "unreachable"> {
  try {
    const response = await fetch(`${origin}${SESSION_PATH}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (response.status === 401) return "no";
    return response.ok ? "yes" : "unreachable";
  } catch {
    return "unreachable";
  }
}

/**
 * Whether Cortex answers and the app's session opens it, in one request where both are so, as at nearly every start: its
 * answer says who is asking, which nothing but a Cortex can. Anything else asks `/api/health` too, for what is there: a
 * 401 can be any server's. `fetch` sends the session, `plainFetch` doesn't.
 */
export async function askCortex(
  origin: string,
  fetch: ServerFetch,
  plainFetch: ServerFetch,
): Promise<{ state: "signed-in" } | { state: "signed-out" } | { state: "unreachable"; error: string | null }> {
  let response: Response;
  try {
    response = await fetch(`${origin}${SESSION_PATH}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (error) {
    return { state: "unreachable", error: nothingAnswered(origin, error) };
  }
  if (response.ok && SessionInfo.safeParse(await response.json().catch(() => null)).success) {
    return { state: "signed-in" };
  }
  const reach = await reachCortex(origin, plainFetch);
  if (!reach.ok) return { state: "unreachable", error: reach.error };
  if (response.status === 401) return { state: "signed-out" };
  // A Cortex whose answer this version doesn't know still opens its board.
  return response.ok ? { state: "signed-in" } : { state: "unreachable", error: null };
}

/**
 * Cortex's boards as the list shows them. `origin` is the API's: in development the Cortex's own, not Vite's. `shown`
 * is the board on screen there, which is listed though archived.
 */
export async function readBoards(origin: string, fetch: ServerFetch, shown: string | null): Promise<DesktopBoardList> {
  const empty = (status: DesktopBoardList["status"], error: string | null = null): DesktopBoardList => ({
    status,
    boards: [],
    error,
  });
  let response: Response;
  try {
    response = await fetch(`${origin}${BOARDS_PATH}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (error) {
    return empty("unreachable", messageOf(error));
  }
  if (response.status === 401) return empty("signed-out");
  const boards = response.ok ? listedBoards(await response.json().catch(() => null), shown) : null;
  if (!boards) return empty("unreachable", `The server answered ${response.status} for its boards.`);
  return { status: "ok", boards, error: null };
}

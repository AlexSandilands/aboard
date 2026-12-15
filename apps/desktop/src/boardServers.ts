import {
  SESSION_PATH,
  BOARDS_PATH,
  parseCortexAddress,
  type DesktopBoardGroup,
  type DesktopServer,
} from "@repo/contracts";
import { healthVerdict, listedBoards, notACortex } from "./boards.logic.ts";

// Asking the two servers what they hold (docs/features/desktop.md#boards-on-a-cortex). `fetch` is given: this computer's
// sends the local token, Cortex's the app's own session cookie, and neither ever the other's.

export type ServerFetch = (url: string, init?: RequestInit) => Promise<Response>;

const TIMEOUT_MS = 8000;

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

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
export async function reachCortex(
  origin: string,
  fetch: ServerFetch,
): Promise<{ ok: true } | { ok: false; error: string }> {
  let body: unknown;
  try {
    const response = await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    body = await response.json().catch(() => null);
  } catch (error) {
    return { ok: false, error: `Nothing answered at ${origin} (${messageOf(error)}).` };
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
 * One server's boards as the list shows them. `origin` is the API's: on this computer the server's own, not Vite's.
 * `shown` is the board on screen there, which is listed though archived.
 */
export async function readBoards(
  server: DesktopServer,
  origin: string,
  fetch: ServerFetch,
  shown: string | null,
): Promise<DesktopBoardGroup> {
  const group = (status: DesktopBoardGroup["status"], error: string | null = null): DesktopBoardGroup => ({
    server,
    status,
    boards: [],
    error,
  });
  let response: Response;
  try {
    response = await fetch(`${origin}${BOARDS_PATH}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (error) {
    return group("unreachable", messageOf(error));
  }
  if (response.status === 401 && server === "cortex") return group("signed-out");
  const boards = response.ok ? listedBoards(await response.json().catch(() => null), shown) : null;
  if (!boards) return group("unreachable", `The server answered ${response.status} for its boards.`);
  return { server, status: "ok", boards, error: null };
}

import {
  AUTHORIZATION_SERVER_PATH,
  AUTHORIZE_PATH,
  CONNECT_CONFIRM_PATH,
  PROTECTED_RESOURCE_PATH,
  REGISTER_PATH,
  TOKEN_PATH,
} from "@repo/contracts";

// The paths an app connecting by signing in uses (ADR 0035), for the guard and the routes (routes/connect.ts).

/** The paths of a resource an app may connect to: the server's `/mcp`, which reaches every board, or one board's. */
export const RESOURCE_PATH = /^(?:\/b\/[a-z0-9]{8})?\/mcp$/;

/** Whether `path` is one of these routes' open paths, for the guard. */
export const isConnectPath = (path: string): boolean =>
  path === AUTHORIZATION_SERVER_PATH ||
  path === AUTHORIZE_PATH ||
  path === CONNECT_CONFIRM_PATH ||
  path === TOKEN_PATH ||
  path === REGISTER_PATH ||
  path === PROTECTED_RESOURCE_PATH ||
  (path.startsWith(`${PROTECTED_RESOURCE_PATH}/`) && RESOURCE_PATH.test(path.slice(PROTECTED_RESOURCE_PATH.length)));

/**
 * Where the metadata of the resource at `path` is, for the 401 that tells an app how to connect; null for a path that
 * is no such resource. `path` is the whole of it, with its board.
 */
export const resourceMetadataPath = (path: string): string | null =>
  RESOURCE_PATH.test(path) ? `${PROTECTED_RESOURCE_PATH}${path}` : null;

/** Whether `resource`, as an access key was issued for it, opens a request to `path` (the whole path, with its board). */
export function resourceOpens(resource: string, origin: string, path: string): boolean {
  if (!resource.startsWith(origin)) return false;
  const of = resource.slice(origin.length);
  // The server's own address reaches every board: a call there is handed on to a board's address with the same key.
  return of === "/mcp" ? RESOURCE_PATH.test(path) : of === path;
}

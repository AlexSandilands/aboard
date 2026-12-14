import { SIGN_IN_PAGE_PATH } from "@repo/contracts";

/** The cloud server's sign-in page, set to come back to the page `at` is on. */
export function signInUrl(at: { pathname: string; search: string; hash: string }): string {
  return `${SIGN_IN_PAGE_PATH}?${new URLSearchParams({ returnTo: at.pathname + at.search + at.hash })}`;
}

/**
 * Whether a refused request means signing in again. Only a cloud server has a sign-in: on a board with an access token,
 * a 401 is a wrong token, which no page here can fix. 403 is about what was asked, not who asks.
 */
export const needsSignIn = (status: number, role: string): boolean => status === 401 && role === "cortex";

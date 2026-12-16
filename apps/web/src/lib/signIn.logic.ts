import { SIGN_IN_PAGE_PATH } from "@repo/contracts";

/** The server's sign-in page, set to come back to the page `at` is on. */
export function signInUrl(at: { pathname: string; search: string; hash: string }): string {
  return `${SIGN_IN_PAGE_PATH}?${new URLSearchParams({ returnTo: at.pathname + at.search + at.hash })}`;
}

/** Whether a refused request means signing in again. 403 is about what was asked, not who asks. */
export const needsSignIn = (status: number): boolean => status === 401;

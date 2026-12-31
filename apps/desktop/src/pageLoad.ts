/** How one load of the window ended. */
export type PageLoad =
  | { outcome: "loaded" }
  | { outcome: "failed"; error: string }
  /** Another page took its place before it was there. */
  | { outcome: "replaced" }
  /** Nothing came in time, so it was called off and the page before it is still there. */
  | { outcome: "stopped" }
  /** The page is there but hasn't finished. It goes on, but the command line doesn't wait any longer. */
  | { outcome: "loading" };

type NavigateListener = (event: unknown, url: string, status: number) => void;

/** The part of Electron's `webContents` a load needs. */
export interface PageLoader {
  /** Settles for this load only: another one that starts meanwhile rejects it with ERR_ABORTED. */
  loadURL: (url: string) => Promise<void>;
  /** Calls off a load whose page isn't there yet. */
  stop: () => void;
  on: (event: "did-navigate", listener: NavigateListener) => unknown;
  off: (event: "did-navigate", listener: NavigateListener) => unknown;
}

/** Shorter than the command line waits for the app's answer. */
export const PAGE_LOAD_MS = 20_000;

/** Loads a page and says how that went. */
export async function loadPage(page: PageLoader, url: string, waitMs = PAGE_LOAD_MS): Promise<PageLoad> {
  /** The HTTP status once the page took the place of the one before it. */
  let status: number | null = null;
  const navigated: NavigateListener = (_event, _url, code) => (status = code);
  const refused = (): PageLoad | null =>
    status !== null && status >= 400 ? { outcome: "failed", error: `HTTP ${status}` } : null;
  page.on("did-navigate", navigated);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const slow = new Promise<PageLoad>((resolve) => {
    timer = setTimeout(() => {
      resolve({ outcome: status === null ? "stopped" : "loading" });
      // Left to go on, it would take the window from whoever went back to work in it.
      if (status === null) page.stop();
    }, waitMs);
  });
  const load = page.loadURL(url).then(
    // A page that says it isn't there loads like any other.
    (): PageLoad => refused() ?? { outcome: "loaded" },
    (error: unknown): PageLoad => {
      // The app has put its own page in the place of the error's.
      const answer = refused();
      if (answer) return answer;
      if ((error as { code?: unknown } | null)?.code === "ERR_ABORTED") return { outcome: "replaced" };
      return { outcome: "failed", error: error instanceof Error ? error.message : String(error) };
    },
  );
  try {
    return await Promise.race([load, slow]);
  } finally {
    clearTimeout(timer);
    page.off("did-navigate", navigated);
  }
}

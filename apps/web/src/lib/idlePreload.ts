/**
 * Fetches the scripts of the windows that open over the board, and of the rich editor, once the page is idle (the build
 * names them in index.html: `idleChunks` in vite.config.ts). Fetched, they are parsed but not run, which is most of what
 * they cost in memory. Kept for as long as the page is open, they are there when the server isn't: while the board is
 * offline, or once an update replaced its files.
 */
export function preloadWhenIdle(): void {
  const files = document.querySelector<HTMLMetaElement>('meta[name="idle-preload"]')?.content.split(" ") ?? [];
  const preload = () => {
    for (const href of files) {
      const link = document.createElement("link");
      link.rel = "modulepreload";
      link.href = href;
      document.head.append(link);
    }
  };
  if (files.length === 0) return;
  if ("requestIdleCallback" in window) requestIdleCallback(preload, { timeout: 10_000 });
  else setTimeout(preload, 1000);
}

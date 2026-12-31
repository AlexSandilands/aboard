// Adapted from T3 Code (apps/web/src/lib/windowControlsOverlay.ts), MIT — see NOTICE.
// Trimmed to the `.wco` and `.wco-start` classes.

interface WindowControlsOverlayLike {
  readonly visible: boolean;
  getTitlebarAreaRect(): { readonly x: number };
  addEventListener(type: "geometrychange", listener: EventListener): void;
}

/**
 * Toggles `.wco` on <html> while the desktop shell paints native window controls over the page, so
 * CSS can shrink the top bars to the overlay and keep content clear of the buttons. `.wco-start` is added where they are at
 * the start of the window, as a Mac's traffic lights are. A Mac's full screen has none, and neither class.
 */
export function syncDocumentWindowControlsOverlayClass(): void {
  const overlay = (navigator as Navigator & { windowControlsOverlay?: WindowControlsOverlayLike })
    .windowControlsOverlay;
  const update = () => {
    const visible = overlay?.visible === true;
    const { classList } = document.documentElement;
    classList.toggle("wco", visible);
    classList.toggle("wco-start", visible && overlay.getTitlebarAreaRect().x > 0);
  };
  update();
  overlay?.addEventListener("geometrychange", update);
}

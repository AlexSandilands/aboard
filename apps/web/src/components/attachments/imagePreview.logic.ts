import type { ImagePreview } from "~/state/ui";

/** Where the open image is among those it was opened with, 1-based; null when it was opened by itself. */
export function previewPlace(preview: ImagePreview): { position: number; total: number; caption: string } | null {
  const index = preview.gallery?.findIndex((image) => image.id === preview.id) ?? -1;
  if (!preview.gallery || index < 0) return null;
  return { position: index + 1, total: preview.gallery.length, caption: preview.gallery[index]!.caption };
}

/** The preview one image on (1) or back (-1); null past either end, and for an image opened by itself. */
export function stepPreview(preview: ImagePreview, by: 1 | -1): ImagePreview | null {
  const place = previewPlace(preview);
  const next = place ? preview.gallery?.[place.position - 1 + by] : undefined;
  return next ? { ...preview, id: next.id, filename: next.caption } : null;
}

/** Which way a key steps the preview; 0 for any other key, and with a modifier, which is the browser's or the app's. */
export function previewKeyStep(
  event: Pick<KeyboardEvent, "key" | "altKey" | "ctrlKey" | "metaKey" | "shiftKey">,
): 1 | -1 | 0 {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return 0;
  return event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
}

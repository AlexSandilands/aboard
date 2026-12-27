import { attachmentNamesIn, imageCaption } from "@repo/contracts";

import { attachmentSrc } from "~/lib/api";
import { cn } from "~/lib/utils";
import { useDialogs, type GalleryImage } from "~/state/ui";
import { useAttachmentSource, useImageMissing } from "./AttachmentSource";

/**
 * Thumbnails of the pasted images a text refers to; a click opens the preview. Ones that don't load are left out (the
 * pill in the text says why) until they arrive, but the preview steps through them all. `large` (the task window) shows them big enough to read a screenshot
 * at a glance.
 */
export function AttachmentThumbs({ text, large = false }: { text: string | null | undefined; large?: boolean }) {
  const images = [...attachmentNamesIn(text)].map(([id, name]) => ({ id, caption: imageCaption(name) }));
  if (images.length === 0) return null;
  return (
    <ul className={cn("mt-1.5 flex flex-wrap empty:hidden", large ? "gap-2" : "gap-1.5")}>
      {images.map((image) => (
        <Thumb key={image.id} image={image} gallery={images} large={large} />
      ))}
    </ul>
  );
}

function Thumb({
  image: { id, caption },
  gallery,
  large,
}: {
  image: GalleryImage;
  gallery: ReadonlyArray<GalleryImage>;
  large: boolean;
}) {
  const openPreview = useDialogs((s) => s.openImagePreview);
  const { taskId, machineName } = useAttachmentSource();
  if (useImageMissing(id)) return null;
  return (
    <li>
      <button
        type="button"
        aria-label={`Preview ${caption}`}
        // Keeps the focus where it is, so a click doesn't blur an editor above (which would save and close it).
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => openPreview({ id, filename: caption, taskId, machineName, gallery })}
        className={cn(
          "block cursor-zoom-in overflow-hidden rounded-md border border-border bg-muted/40 outline-none hover:border-ring focus-visible:ring-2 focus-visible:ring-ring",
          large ? "h-32 w-48" : "size-14",
        )}
      >
        <img src={attachmentSrc(id)} alt="" loading="lazy" className="size-full object-cover" />
      </button>
    </li>
  );
}

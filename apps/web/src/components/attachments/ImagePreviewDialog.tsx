import { ImageOffIcon } from "lucide-react";
import { useState } from "react";

import { Dialog, DialogPopup, DialogTitle } from "~/components/ui/dialog";
import { attachmentSrc } from "~/lib/api";
import { useDialogs } from "~/state/ui";
import { missingImageText } from "./missingImage.logic";

/** A pasted image at full size, opened from a pill or a thumbnail. One that doesn't load says why. */
export function ImagePreviewDialog() {
  const image = useDialogs((s) => s.imagePreview);
  const close = useDialogs((s) => s.closeImagePreview);
  const [failed, setFailed] = useState<string | null>(null);
  return (
    <Dialog open={image !== null} onOpenChange={(open) => !open && close()}>
      <DialogPopup className="max-w-5xl">
        {image ? (
          <>
            <DialogTitle className="sr-only">{image.filename}</DialogTitle>
            {failed === image.id ? (
              <div className="flex flex-col items-center gap-2 px-6 py-12 text-center text-sm text-muted-foreground">
                <ImageOffIcon className="size-8" aria-hidden />
                <p className="font-medium text-foreground">{image.filename}</p>
                <p>{missingImageText(image.machineName)}</p>
              </div>
            ) : (
              <img
                key={image.id}
                src={attachmentSrc(image.id)}
                alt={image.filename}
                className="max-h-[80vh] w-full rounded-lg object-contain"
                onLoad={() => setFailed(null)}
                onError={() => setFailed(image.id)}
              />
            )}
          </>
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

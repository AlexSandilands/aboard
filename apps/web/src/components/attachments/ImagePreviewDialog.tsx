import { ImageOffIcon } from "lucide-react";

import { Dialog, DialogPopup, DialogTitle } from "~/components/ui/dialog";
import { attachmentSrc } from "~/lib/api";
import { useTaskDetail } from "~/state/queries";
import { useDialogs } from "~/state/ui";
import { useImageProbe } from "./AttachmentSource";
import { missingImageText } from "./missingImage.logic";

/**
 * A pasted image at full size, opened from a pill or a thumbnail. One that doesn't load says why, and shows once its
 * task changes and it loads (an image copied back from a machine while the preview is open).
 */
export function ImagePreviewDialog() {
  const image = useDialogs((s) => s.imagePreview);
  const close = useDialogs((s) => s.closeImagePreview);
  const revision = useTaskDetail(image?.taskId).dataUpdatedAt;
  const missing = useImageProbe(image?.id, revision);
  return (
    <Dialog open={image !== null} onOpenChange={(open) => !open && close()}>
      <DialogPopup className="max-w-5xl">
        {image ? (
          <>
            <DialogTitle className="sr-only">{image.filename}</DialogTitle>
            {missing ? (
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
              />
            )}
          </>
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

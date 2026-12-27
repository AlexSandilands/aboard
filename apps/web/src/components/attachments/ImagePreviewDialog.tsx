import { ChevronLeftIcon, ChevronRightIcon, ImageOffIcon, XIcon } from "lucide-react";
import type { KeyboardEvent } from "react";

import { Button } from "~/components/ui/button";
import { Dialog, DialogClose, DialogPopup, DialogTitle } from "~/components/ui/dialog";
import { attachmentSrc } from "~/lib/api";
import { cn } from "~/lib/utils";
import { useTaskDetail } from "~/state/queries";
import { useDialogs, type ImagePreview } from "~/state/ui";
import { useImageProbe } from "./AttachmentSource";
import { previewKeyStep, previewPlace, stepPreview } from "./imagePreview.logic";
import { missingImageText } from "./missingImage.logic";

/**
 * A pasted image at full size, opened from a pill or a thumbnail. One opened among others (a task's screenshots, a
 * step's) has its caption under it, and the buttons and arrow keys step through them. One that doesn't load says why,
 * and shows once its task changes and it loads (an image copied back from a machine while the preview is open).
 */
export function ImagePreviewDialog() {
  const image = useDialogs((s) => s.imagePreview);
  const open = useDialogs((s) => s.openImagePreview);
  const close = useDialogs((s) => s.closeImagePreview);
  const revision = useTaskDetail(image?.taskId).dataUpdatedAt;
  const missing = useImageProbe(image?.id, revision);
  const place = image ? previewPlace(image) : null;
  const several = place !== null && place.total > 1;

  const onKeyDown = (event: KeyboardEvent) => {
    const by = previewKeyStep(event);
    if (!image || !several || by === 0) return;
    event.preventDefault();
    const next = stepPreview(image, by);
    if (next) open(next);
  };

  return (
    <Dialog open={image !== null} onOpenChange={(next) => !next && close()}>
      <DialogPopup className="max-w-5xl" showCloseButton={false} onKeyDown={onKeyDown}>
        {image ? (
          <>
            <DialogTitle className="sr-only">{image.filename}</DialogTitle>
            {/* One height for all of several, so the buttons stay under the pointer from a wide image to a tall one. */}
            <div className={cn("flex min-h-0 flex-col items-center justify-center", several && "h-[75vh]")}>
              {missing ? (
                <div className="flex flex-col items-center gap-2 px-6 py-12 text-center text-sm text-muted-foreground">
                  <ImageOffIcon className="size-8" aria-hidden />
                  {/* Among others its caption is in the bar below. */}
                  {place ? null : <p className="font-medium text-foreground">{image.filename}</p>}
                  <p>{missingImageText(image.machineName)}</p>
                </div>
              ) : (
                <img
                  key={image.id}
                  src={attachmentSrc(image.id)}
                  alt={image.filename}
                  className={cn("w-full rounded-lg object-contain", several ? "h-full min-h-0" : "max-h-[80vh]")}
                />
              )}
            </div>
            {place ? (
              <div className="flex shrink-0 items-center gap-2 border-t border-border/65 px-3 py-2">
                {several ? <StepButton image={image} by={-1} onStep={open} /> : null}
                <div aria-live="polite" className="flex min-w-0 flex-1 flex-col items-center text-center">
                  <span className="text-sm text-foreground wrap-anywhere">{place.caption}</span>
                  {several ? (
                    <span className="text-xs text-muted-foreground tabular-nums">
                      {place.position} of {place.total}
                    </span>
                  ) : null}
                </div>
                {several ? <StepButton image={image} by={1} onStep={open} /> : null}
              </div>
            ) : null}
            {/* It sits on the image, so it carries its own backing: the usual ghost one is lost on a light screenshot. */}
            <DialogClose
              aria-label="Close"
              className="absolute end-2 top-2"
              render={<Button size="icon" variant="media-close" />}
            >
              <XIcon />
            </DialogClose>
          </>
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

function StepButton({ image, by, onStep }: { image: ImagePreview; by: 1 | -1; onStep: (image: ImagePreview) => void }) {
  const next = stepPreview(image, by);
  return (
    <Button
      variant="ghost"
      size="icon"
      aria-label={by < 0 ? "Previous image" : "Next image"}
      // Not `disabled`: at either end that would drop the focus out of the dialog, and the arrow keys with it.
      aria-disabled={!next}
      onClick={() => next && onStep(next)}
    >
      {by < 0 ? <ChevronLeftIcon /> : <ChevronRightIcon />}
    </Button>
  );
}

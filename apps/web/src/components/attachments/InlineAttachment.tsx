import { attachmentSrc } from "~/lib/api";
import { useDialogs } from "~/state/ui";
import { AttachmentPill } from "./AttachmentPill";
import { useAttachmentSource, useImageMissing } from "./AttachmentSource";

/**
 * A pasted image shown in place, at most the column's width, for Markdown at the document size (the task window).
 * A click opens the preview, as a pill or a thumbnail does; one that doesn't load falls back to the pill, which says
 * why, and shows once it arrives.
 */
export function InlineAttachment({ id, name }: { id: string; name: string }) {
  const openPreview = useDialogs((s) => s.openImagePreview);
  const { taskId, machineName } = useAttachmentSource();
  if (useImageMissing(id)) return <AttachmentPill id={id} name={name} />;
  return (
    <button
      type="button"
      title={`Preview ${name}`}
      onClick={() => openPreview({ id, filename: name, taskId, machineName })}
      className="my-1 block max-w-full cursor-zoom-in overflow-hidden rounded-lg border border-border bg-muted/40 outline-none hover:border-ring focus-visible:ring-2 focus-visible:ring-ring"
    >
      <img
        src={attachmentSrc(id)}
        alt={name}
        loading="lazy"
        className="block h-auto max-h-[36rem] max-w-full object-contain"
      />
    </button>
  );
}

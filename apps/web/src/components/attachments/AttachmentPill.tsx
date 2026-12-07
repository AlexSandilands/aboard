import { ImageIcon, ImageOffIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { useDialogs } from "~/state/ui";
import { useAttachmentSource, useImageMissing } from "./AttachmentSource";
import { missingImageText } from "./missingImage.logic";

/**
 * A pasted image in the text: a pill with its name that opens the preview. One that doesn't load says why: still on
 * the machine holding the task, or missing.
 */
export function AttachmentPill({ id, name }: { id: string; name: string }) {
  const openPreview = useDialogs((s) => s.openImagePreview);
  const { taskId, machineName } = useAttachmentSource();
  const missing = useImageMissing(id);
  const why = missing ? missingImageText(machineName) : null;
  const Icon = missing ? ImageOffIcon : ImageIcon;
  return (
    <button
      type="button"
      title={why ? `${name}: ${why}` : `Preview ${name}`}
      onClick={() => openPreview({ id, filename: name, taskId, machineName })}
      className={cn(
        "mx-0.5 inline-flex cursor-zoom-in items-center gap-1 rounded-full border border-border bg-muted/50 px-2 py-px align-baseline text-xs text-foreground/85 outline-none hover:border-ring focus-visible:ring-2 focus-visible:ring-ring",
        missing ? "max-w-80 border-dashed" : "max-w-48",
      )}
    >
      <Icon className="size-3 shrink-0 text-muted-foreground" aria-hidden />
      <span className="min-w-12 truncate">{name}</span>
      {why ? <span className="min-w-0 truncate text-muted-foreground">· {why}</span> : null}
    </button>
  );
}

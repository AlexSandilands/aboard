import { planScreenshots, type TaskDetail, type TaskScreenshot } from "@repo/contracts";
import { ImageOffIcon } from "lucide-react";

import { useAttachmentSource, useImageMissing } from "~/components/attachments/AttachmentSource";
import { missingImageText } from "~/components/attachments/missingImage.logic";
import { attachmentSrc } from "~/lib/api";
import { IN_LINE } from "~/components/shared/OneRow";
import { cn } from "~/lib/utils";
import { useDialogs } from "~/state/ui";
import { NO_SCREENSHOTS } from "./sections.logic";
import { TaskSection } from "./TaskSection";

/**
 * Every screenshot the plan's steps carry in one place, so a UI change can be checked without running the app. The
 * images stay in the steps' notes (see planScreenshots); a click opens one large, with the rest a step away.
 */
export function ScreenshotsSection({ task }: { task: TaskDetail }) {
  const screenshots = planScreenshots(task.phases);
  return (
    <TaskSection title="Screenshots">
      {screenshots.length === 0 ? (
        <p className={cn(IN_LINE, "py-1 text-xs text-muted-foreground")}>{NO_SCREENSHOTS}</p>
      ) : (
        <ul className={cn(IN_LINE, "grid grid-cols-2 gap-3 pt-1 @min-[460px]:grid-cols-3")}>
          {screenshots.map((screenshot) => (
            <Screenshot key={screenshot.id} screenshot={screenshot} gallery={screenshots} />
          ))}
        </ul>
      )}
    </TaskSection>
  );
}

function Screenshot({
  screenshot: { id, caption, step, stepTitle },
  gallery,
}: {
  screenshot: TaskScreenshot;
  gallery: ReadonlyArray<TaskScreenshot>;
}) {
  const openPreview = useDialogs((s) => s.openImagePreview);
  const { taskId, machineName } = useAttachmentSource();
  const missing = useImageMissing(id);
  return (
    <li className="min-w-0">
      <button
        type="button"
        title={`${caption}\nStep ${step} ${stepTitle}`}
        onClick={() => openPreview({ id, filename: caption, taskId, machineName, gallery })}
        className="group/shot flex w-full cursor-zoom-in flex-col gap-1 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span
          className={cn(
            "flex aspect-[16/10] w-full items-center justify-center overflow-hidden rounded-md border border-border bg-muted/40 group-hover/shot:border-ring",
            missing && "border-dashed",
          )}
        >
          {missing ? (
            <span className="flex flex-col items-center gap-1 px-2 text-center text-2xs text-muted-foreground">
              <ImageOffIcon className="size-4" aria-hidden />
              {missingImageText(machineName)}
            </span>
          ) : (
            // Whole, not cropped: a phone-width capture is as much of the change as a wide one.
            <img src={attachmentSrc(id)} alt="" loading="lazy" className="size-full object-contain" />
          )}
        </span>
        <span className="line-clamp-2 px-0.5 text-xs text-muted-foreground wrap-anywhere group-hover/shot:text-foreground">
          {caption}
        </span>
      </button>
    </li>
  );
}

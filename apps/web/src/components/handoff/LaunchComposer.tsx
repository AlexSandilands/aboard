import { ArrowUpIcon } from "lucide-react";
import type { ReactNode } from "react";
import { IS_MAC } from "~/components/layout/keyboard";
import { formatShortcut } from "~/components/layout/keyboard.logic";
import { Skeleton } from "~/components/ui/skeleton";
import { Spinner } from "~/components/ui/spinner";
import { WhereStripSeparator } from "./HandoffWhereStrip";
import { LaunchImageThumbs, type useLaunchImages } from "./LaunchImages";

/**
 * The composer of every launch window (T3 Code, a CLI, a planning session for several tasks): the first message to edit,
 * its toolbar, and the button that starts it. The strip and the notes under it are the children.
 */
export function LaunchComposer({
  prompt,
  onPrompt,
  onSubmit,
  startLabel,
  blocker,
  pending,
  images,
  toolbar,
  end,
  children,
}: {
  prompt: string;
  onPrompt: (prompt: string) => void;
  /** The form was sent, by the button or Ctrl/⌘ Enter; the window checks again that it can start. */
  onSubmit: () => void;
  /** What the button starts: "Start thread". */
  startLabel: string;
  /** Why it can't start now, shown on the button, or null. */
  blocker: string | null;
  pending: boolean;
  /** Images pasted into the message, where the window takes them. */
  images?: ReturnType<typeof useLaunchImages>;
  toolbar: ReactNode;
  /** Beside the start button. */
  end?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <form
      className="flex flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      <div className="relative z-10 rounded-2xl border border-border bg-card shadow-sm/5">
        <textarea
          value={prompt}
          onChange={(event) => onPrompt(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              onSubmit();
            }
          }}
          {...images?.handlers}
          aria-label="First message"
          className="field-sizing-content mx-2 mt-2 block max-h-72 min-h-26 w-[calc(100%-1rem)] resize-none bg-transparent px-3 pt-2 pb-2 text-sm leading-relaxed outline-none placeholder:text-muted-foreground"
        />
        {images ? <LaunchImageThumbs state={images} /> : null}
        {/* Wraps on a phone, where not even the shortest model name leaves room for the rest. */}
        <div className="flex min-w-0 items-center gap-1 px-3 pb-3 max-sm:flex-wrap">
          {toolbar}
          <div className="ms-auto flex shrink-0 items-center gap-1.5">
            {end}
            <button
              type="submit"
              aria-label={startLabel}
              title={blocker ?? `${startLabel} (${formatShortcut("mod+enter", IS_MAC)})`}
              disabled={!!blocker || pending || !prompt.trim()}
              className="flex size-8 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground outline-none transition-opacity hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
            >
              {pending ? <Spinner className="size-4" /> : <ArrowUpIcon className="size-4" />}
            </button>
          </div>
        </div>
      </div>
      {children}
    </form>
  );
}

/** Stands in for the folder and branch pickers of the strip while the options load. */
export function WhereStripSkeleton() {
  return (
    <>
      <Skeleton className="my-1 h-4 w-28" />
      <WhereStripSeparator />
      <Skeleton className="my-1 h-4 w-36" />
    </>
  );
}

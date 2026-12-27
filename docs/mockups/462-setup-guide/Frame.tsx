// One screen of the guide: a title, one line, the part, and its buttons at the foot. The window and the list on the
// board both use it, so a step is written once.
import { createContext, type ReactNode, use, useEffect, useRef } from "react";
import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import { goBack, goOn, type StepId, useMock } from "./state";

export const InWindow = createContext(false);

export interface Action {
  label: string;
  onClick: () => void;
  busy?: boolean;
  disabled?: boolean;
}

export function Frame({
  id,
  title,
  line,
  children,
  primary,
  back,
  skippable = true,
  later,
  noBack = false,
}: {
  id: StepId;
  title: string;
  line: ReactNode;
  children: ReactNode;
  primary: Action;
  /** Back within the step; without it, Back goes to the step before. */
  back?: (() => void) | undefined;
  /** Not once the step is done, as there is nothing left to skip. */
  skippable?: boolean;
  /** What Not now does, where the step is done but still has something to offer. */
  later?: (() => void) | undefined;
  /** Where what came before can't be undone. */
  noBack?: boolean;
}) {
  const inWindow = use(InWindow);
  const { back: from, marks } = useMock();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus({ preventScroll: true }), [title]);
  const alone = from.length > 0;
  const fromSettings = from.at(-1) === "settings";
  return (
    <>
      <div className={cn("min-h-0 flex-1 overflow-y-auto", inWindow ? "px-5 pt-6 pb-6 sm:px-8 sm:pt-7" : "px-4 py-5")}>
        <h2
          ref={heading}
          tabIndex={-1}
          className={cn("font-semibold text-foreground outline-none", inWindow ? "text-xl" : "text-base")}
        >
          {title}
        </h2>
        <p className="mt-1.5 max-w-xl text-sm leading-relaxed text-muted-foreground">{line}</p>
        <div className="mt-5 space-y-4">{children}</div>
      </div>
      <footer
        className={cn(
          "flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border/60",
          inWindow ? "px-5 py-3.5 sm:px-8" : "px-4 py-3",
        )}
      >
        {!noBack && (back || (alone ? !fromSettings : inWindow)) ? (
          <Button variant="ghost" className="-ms-3" onClick={back ?? (() => goBack(id))}>
            Back
          </Button>
        ) : null}
        <span className="flex-1" />
        {later || (skippable && marks[id] !== "done") ? (
          <Button variant="ghost-muted" onClick={later ?? (() => goOn(id, "skipped"))}>
            {alone || later ? "Not now" : "Skip"}
          </Button>
        ) : null}
        <Button busy={primary.busy} disabled={primary.disabled} onClick={primary.onClick}>
          {primary.label}
        </Button>
      </footer>
    </>
  );
}

// One screen of the guide: a title, one line, the part, and its buttons at the foot.
import { type ReactNode, useEffect, useRef } from "react";
import { Button } from "~/components/ui/button";
import { goBack, goOn, type StepId, useMock } from "./state";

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
  const { back: from, marks } = useMock();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus({ preventScroll: true }), [title]);
  const alone = from.length > 0;
  const fromSettings = from.at(-1) === "settings";
  return (
    <>
      <div className="min-h-0 flex-1 overflow-y-auto px-5 pt-6 pb-6 sm:px-8 sm:pt-7">
        <h2
          ref={heading}
          tabIndex={-1}
          className="text-xl font-semibold text-foreground outline-none"
        >
          {title}
        </h2>
        <p className="mt-1.5 max-w-xl text-sm leading-relaxed text-muted-foreground">{line}</p>
        <div className="mt-5 space-y-4">{children}</div>
      </div>
      <footer
        className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border/60 px-5 py-3.5 sm:px-8"
      >
        {!noBack && (back || !fromSettings) ? (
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

// One screen of the guide: a title, one line, the part, and its buttons at the foot.
import { type ReactNode, useEffect, useRef, useState } from "react";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { Button } from "~/components/ui/button";
import { useGuide } from "./guide";
import type { GuideStep } from "./setup.logic";

/** A screen's title. It takes the focus as the screen comes, so a screen reader says where the guide is. */
export function ScreenTitle({ children }: { children: string }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus({ preventScroll: true }), [children]);
  return (
    <h2 ref={heading} tabIndex={-1} className="text-xl font-semibold text-foreground outline-none">
      {children}
    </h2>
  );
}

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
  done,
  primary,
}: {
  id: GuideStep;
  title: string;
  /** Null where the part says it all. */
  line: string | null;
  children: ReactNode;
  /** Nothing is left to do here, so there is nothing to skip: the button goes on. */
  done: boolean;
  /** What the button does while there is; a node takes its place. */
  primary: Action | { node: ReactNode };
}) {
  const { from, goOn, goBack } = useGuide();
  const [leaving, setLeaving] = useState<"done" | "skip" | null>(null);
  const alone = from.length > 0;
  const leave = (how: "done" | "skip") => {
    setLeaving(how);
    void goOn(id).finally(() => setLeaving(null));
  };
  const action = done ? { label: alone ? "Done" : "Continue", onClick: () => leave("done") } : primary;
  return (
    <>
      <div className="min-h-0 flex-1 overflow-y-auto px-5 pt-3 pb-6 sm:px-8 sm:pt-4">
        <ScreenTitle>{title}</ScreenTitle>
        {line ? <p className="mt-1.5 max-w-xl text-sm leading-relaxed text-muted-foreground">{line}</p> : null}
        <EditingControls needsManage className="mt-5 space-y-4">
          {children}
        </EditingControls>
      </div>
      <footer className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border/60 px-5 py-3.5 sm:px-8">
        {/* A step opened from Settings has Settings behind it, which Not now goes back to. */}
        {from.at(-1) === "settings" ? null : (
          <Button variant="ghost" className="-ms-3" onClick={() => goBack(id)}>
            Back
          </Button>
        )}
        <span className="flex-1" />
        {done ? null : (
          <Button variant="ghost-muted" busy={leaving === "skip"} onClick={() => leave("skip")}>
            {alone ? "Not now" : "Skip"}
          </Button>
        )}
        <EditingControls needsManage>
          {"node" in action ? (
            action.node
          ) : (
            <Button
              busy={("busy" in action && action.busy) || leaving === "done"}
              disabled={"disabled" in action && action.disabled}
              onClick={action.onClick}
            >
              {action.label}
            </Button>
          )}
        </EditingControls>
      </footer>
    </>
  );
}

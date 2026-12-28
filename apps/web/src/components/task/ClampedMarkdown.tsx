import { useLayoutEffect, useRef, useState } from "react";

import { Markdown } from "~/components/markdown/Markdown";
import { InlineButton } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import { usePanelTaskLinks } from "./PanelTaskLinks";

/** Notes clamped to a few lines with a "more" toggle when they overflow. */
export function ClampedMarkdown({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const taskLinks = usePanelTaskLinks();
  const ref = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || !contentRef.current || expanded) return;
    const check = () => setOverflows(element.scrollHeight > element.clientHeight + 1);
    check();
    // The clamped box keeps its height as the text changes; observing the content catches that.
    const observer = new ResizeObserver(check);
    observer.observe(element);
    observer.observe(contentRef.current);
    return () => observer.disconnect();
  }, [expanded]);

  return (
    <div className="mt-1.5">
      <div
        ref={ref}
        className={cn(!expanded && "max-h-[4.5rem] overflow-hidden", !expanded && overflows && "mask-b-from-50%")}
      >
        <div ref={contentRef}>
          <Markdown size="sm" taskLinks={taskLinks}>
            {text}
          </Markdown>
        </div>
      </div>
      {overflows || expanded ? (
        <span className="text-xs">
          <InlineButton tone="muted" onClick={() => setExpanded((value) => !value)}>
            {expanded ? "less" : "more"}
          </InlineButton>
        </span>
      ) : null}
    </div>
  );
}

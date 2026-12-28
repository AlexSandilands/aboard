// The guide:  a window over the board, one screen at a time.
import { XIcon } from "lucide-react";
import { useEffect, useRef } from "react";
import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import { Choose } from "./Choose";
import { End } from "./End";
import { type Mock, setMock, type StepId, stepsOf, useMock } from "./state";
import { STEPS } from "./steps";

const close = () => setMock({ guide: null, back: [] });

export function GuideWindow({ at }: { at: "choose" | StepId | "end" }) {
  const mock = useMock();
  const only = mock.back.length === 1 && mock.back[0] === "settings";
  const popup = useRef<HTMLDivElement>(null);
  useEffect(() => {
    popup.current?.focus();
    // On the window, as a screen that goes takes the focus with it.
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && close();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const Step = at === "choose" ? Choose : at === "end" ? End : STEPS[at].Step;
  return (
    <div className="absolute inset-0 z-40 flex items-center justify-center bg-black/32 backdrop-blur-sm sm:p-6">
      <div
        ref={popup}
        role="dialog"
        aria-modal
        aria-label="Setup guide"
        tabIndex={-1}
        className={cn(
          "relative flex size-full flex-col overflow-hidden bg-popover text-popover-foreground outline-none sm:h-auto sm:max-h-full sm:max-w-2xl sm:rounded-2xl sm:border sm:shadow-2xl/40",
          !only && "sm:min-h-[min(35rem,100%)]",
        )}
      >
        <header className="flex h-12 shrink-0 items-center gap-4 ps-5 pe-2 sm:ps-8 sm:pe-3">
          {only ? (
            <span className="text-xs font-medium text-muted-foreground">{STEPS[at as StepId].name}</span>
          ) : (
            <Progress mock={mock} at={at} />
          )}
          <Button
            size="icon-sm"
            variant="ghost-muted"
            className="ms-auto"
            aria-label="Close. The guide stays in Settings"
            title="Close. The guide stays in Settings"
            onClick={close}
          >
            <XIcon />
          </Button>
        </header>
        <div key={at} className="flex min-h-0 flex-1 flex-col">
          <Step />
        </div>
      </div>
    </div>
  );
}

/** A segment for each step, as a task's plan has. Nothing to count before a path is chosen. */
function Progress({ mock, at }: { mock: Mock; at: "choose" | StepId | "end" }) {
  if (at === "choose" || mock.path === null) return <span className="text-xs font-medium text-muted-foreground">Setup</span>;
  const steps = stepsOf(mock);
  // Bringing old boards back is opened from the first question, and isn't one of the steps.
  if (at !== "end" && !steps.includes(at)) return <span className="text-xs font-medium text-muted-foreground">{STEPS[at].name}</span>;
  const now = at === "end" ? steps.length : steps.indexOf(at);
  return (
    <div className="flex items-center gap-3">
      <Segments steps={steps} mock={mock} at={at} className="w-32" />
      <span className="text-xs text-muted-foreground tabular-nums">
        {at === "end" ? "Done" : `${STEPS[at].name} · ${now + 1} of ${steps.length}`}
      </span>
    </div>
  );
}

export function Segments({
  steps,
  mock,
  at,
  className,
}: {
  steps: StepId[];
  mock: Mock;
  at: string;
  className?: string;
}) {
  return (
    <span aria-hidden className={cn("flex shrink-0 items-center gap-1", className)}>
      {steps.map((id) => (
        <span
          key={id}
          className={cn(
            "h-[3px] min-w-0 flex-1 rounded-full",
            id === at
              ? "bg-primary"
              : mock.marks[id] === "done"
                ? "bg-success"
                : mock.marks[id] === "skipped"
                  ? "bg-warning"
                  : "bg-muted-foreground/25",
          )}
        />
      ))}
    </span>
  );
}

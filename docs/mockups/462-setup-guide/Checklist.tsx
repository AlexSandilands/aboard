// Version 2: the guide as a list at the top of the board, which stays there until it is done or closed. The board works
// all the while, and the steps can be done in any order.
import { CheckIcon, MinusIcon, SendIcon, XIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { SplitBack, SplitCard, SplitList, SplitListItem } from "~/components/settings/agents/SplitCard";
import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import { Choose } from "./Choose";
import { End } from "./End";
import { Segments } from "./GuideWindow";
import { type Mock, NAMES, setMock, stepsOf, useMock } from "./state";
import { STEPS } from "./steps";

export function Checklist() {
  const mock = useMock();
  const { item, path, marks, names } = mock;
  const steps = path === null ? [] : stepsOf(mock);
  const done = steps.filter((id) => marks[id] === "done").length;
  const Step = item === "choose" ? Choose : item === "end" ? End : STEPS[item].Step;
  // On a phone the list and a step take turns, as on the Settings pages.
  const [opened, setOpened] = useState(true);
  const pick = (next: Mock["item"]) => {
    setMock({ item: next, back: [] });
    setOpened(true);
  };
  return (
    <section aria-label="Setup" className="mx-auto max-w-4xl px-(--workspace-gutter-start) pt-5 pb-6">
      <header className="mb-2.5 flex min-h-7 items-center gap-3 ps-1">
        <h2 className="text-sm font-medium text-foreground/90">Set up your board</h2>
        {steps.length > 0 ? (
          <>
            <Segments steps={steps} mock={mock} at="" className="w-24" />
            <span className="text-xs text-muted-foreground tabular-nums">
              {done} of {steps.length} done
            </span>
          </>
        ) : null}
        <Button
          size="icon-xs"
          variant="ghost-muted"
          className="ms-auto"
          aria-label="Close the list. It stays in Settings"
          title="Close the list. It stays in Settings"
          onClick={() => setMock({ list: false, back: [] })}
        >
          <XIcon />
        </Button>
      </header>
      {path === null ? (
        <div className="rounded-xl border border-border/60 bg-card/40 shadow-xs/5">
          {item === "backup" ? <Step /> : <Choose />}
        </div>
      ) : (
        <SplitCard
          detailOpen={opened}
          list={
            <SplitList label="Setup steps">
              <SplitListItem
                icon={<Mark state="done" />}
                title={path === "sail" ? NAMES[names].sailIs : NAMES[names].meIs}
                subtitle="Click to change"
                selected={item === "choose"}
                onSelect={() => pick("choose")}
              />
              {steps.map((id, index) => (
                <SplitListItem
                  key={id}
                  icon={<Mark state={marks[id]}>{index + 1}</Mark>}
                  title={STEPS[id].name}
                  subtitle={
                    marks[id] === "done" ? doneLine(id, mock) : marks[id] === "skipped" ? "Not set up yet" : undefined
                  }
                  selected={item === id}
                  onSelect={() => pick(id)}
                />
              ))}
              <SplitListItem
                icon={<Mark><SendIcon aria-hidden /></Mark>}
                title="Your first task"
                selected={item === "end"}
                onSelect={() => pick("end")}
              />
            </SplitList>
          }
        >
          <div className="flex h-full min-h-88 flex-col">
            <div className="pt-3 @min-[48rem]/split:hidden">
              <SplitBack label="All steps" onBack={() => setOpened(false)} />
            </div>
            <Step key={item} />
          </div>
        </SplitCard>
      )}
    </section>
  );
}

/** What a finished step came to, so the list says it without opening the step. */
function doneLine(id: keyof typeof STEPS, mock: Mock): string {
  switch (id) {
    case "agents": {
      const count = Object.values(mock.connected).filter(Boolean).length;
      return `${count} connected`;
    }
    case "github":
      return "Signed in";
    case "project":
      return mock.projects.join(", ");
    case "sail":
      return mock.paused ? "Paused" : `On, ${mock.atOnce} at once`;
    case "backup":
      return "Every hour";
  }
}

function Mark({ state, children }: { state?: "done" | "skipped" | undefined; children?: ReactNode }) {
  return (
    <span
      className={cn(
        "flex size-5 items-center justify-center rounded-full text-xs tabular-nums [&_svg]:size-3.5",
        state === "done"
          ? "bg-success/12 text-success-foreground"
          : state === "skipped"
            ? "bg-warning/12 text-warning-foreground"
            : "bg-muted text-muted-foreground",
      )}
    >
      {state === "done" ? <CheckIcon aria-label="Done" /> : state === "skipped" ? <MinusIcon aria-label="Skipped" /> : children}
    </span>
  );
}

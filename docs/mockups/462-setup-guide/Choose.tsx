// The first question: which of the two ways to use the board. A card is the answer: a click goes straight on.
import { CheckIcon, ChevronRightIcon, GitMergeIcon, ListChecksIcon, UserIcon } from "lucide-react";
import { type ReactNode, use } from "react";
import { SailIcon } from "~/components/sail/SailIcon";
import { ProviderIcon } from "~/components/settings/agents/ProviderIcon";
import { cn } from "~/lib/utils";
import { InWindow } from "./Frame";
import { Button } from "~/components/ui/button";
import { goneBoards } from "./boards";
import { choose, makesWay, NAMES, openStep, type Path, stepsOf, useMock } from "./state";

export function Choose() {
  const mock = useMock();
  const inWindow = use(InWindow);
  const names = NAMES[mock.names];
  const count = (path: Path) => {
    const left = stepsOf({ ...mock, path }).filter((id) => mock.marks[id] !== "done").length;
    return left === 0 ? "All set up" : `${left} short ${left === 1 ? "step" : "steps"}`;
  };
  return (
    <div className={cn("min-h-0 flex-1 overflow-y-auto", inWindow ? "px-5 pt-6 pb-7 sm:px-8 sm:pt-7" : "px-4 py-5")}>
      <h2 className={cn("font-semibold text-foreground", inWindow ? "text-xl" : "text-base")}>{names.question}</h2>
      <p className="mt-1.5 text-sm text-muted-foreground">You can switch at any time, in Settings.</p>
      <div className="mt-5 grid gap-3 sm:grid-cols-2">
        <Card
          path="me"
          name={names.me}
          count={count("me")}
          picture={
            <Flow
              from={{ icon: <UserIcon />, label: "You" }}
              to={{ icon: <ListChecksIcon />, label: "Board" }}
            />
          }
        >
          Work with your agents as you do now. They log tasks, write plans and tick off steps here, so you see it all in one
          place.
        </Card>
        <Card
          path="sail"
          name={names.sail}
          count={count("sail")}
          picture={
            <Flow
              from={{ icon: <SailIcon />, label: "Sail", lit: true }}
              to={{ icon: <GitMergeIcon />, label: "Pull request" }}
            />
          }
        >
          Plan a task and flag it. Sail, the board's own automation, starts an agent on it, then has its pull request
          reviewed and fixed.
        </Card>
      </div>
      {/* Asked here, not at the backup: once a project is added, the empty first board no longer makes way. */}
      <div className="mt-4 flex min-h-8 items-center gap-2 text-sm text-muted-foreground">
        {mock.boards.length > 0 ? (
          <>
            <CheckIcon aria-hidden className="size-4 text-success" />
            {mock.boards.join(" and ")} {mock.boards.length === 1 ? "is" : "are"} back, and backed up every hour.
          </>
        ) : makesWay(mock) && (mock.marks.backup !== "done" || goneBoards(mock).length > 0) ? (
          <>
            Had a board before?
            <Button size="sm" variant="outline" onClick={() => openStep("backup", "choose")}>
              Bring it back
            </Button>
          </>
        ) : null}
      </div>
    </div>
  );
}

function Card({
  path,
  name,
  count,
  picture,
  children,
}: {
  path: Path;
  name: string;
  count: string;
  picture: ReactNode;
  children: ReactNode;
}) {
  const chosen = useMock((m) => m.path) === path;
  return (
    <button
      type="button"
      onClick={() => choose(path)}
      className={cn(
        "group flex min-w-0 cursor-pointer flex-col rounded-xl border bg-card/40 text-left transition-colors outline-none hover:border-primary/60 hover:bg-accent/30 focus-visible:ring-2 focus-visible:ring-ring",
        chosen ? "border-primary/60" : "border-border/70",
      )}
    >
      {picture}
      <span className="flex flex-1 flex-col gap-1.5 p-4">
        <span className="flex items-center gap-2 text-base font-medium text-foreground">
          {name}
          {chosen ? <CheckIcon aria-label="Your choice now" className="size-4 text-primary" /> : null}
        </span>
        <span className="text-sm leading-relaxed text-muted-foreground">{children}</span>
        <span className="mt-auto flex items-center gap-1 pt-3 text-xs font-medium text-foreground/80">
          {count}
          <ChevronRightIcon
            aria-hidden
            className="size-3.5 text-muted-foreground transition-transform group-hover:translate-x-0.5 motion-reduce:transition-none"
          />
        </span>
      </span>
    </button>
  );
}

interface End {
  icon: ReactNode;
  label: string;
  lit?: boolean;
}

/** Who starts, the agents, and what comes of it. */
function Flow({ from, to }: { from: End; to: End }) {
  return (
    <span
      aria-hidden
      className="flex items-start justify-center gap-1.5 rounded-t-[calc(var(--radius-xl)-1px)] border-b border-border/50 bg-muted/25 px-3 pt-5 pb-4"
    >
      <Stop {...from} />
      <Line />
      <span className="flex w-20 min-w-0 flex-col items-center gap-1.5">
        <span className="flex h-10 items-center -space-x-1.5">
          {(["claude-code", "codex", "antigravity"] as const).map((id) => (
            <span
              key={id}
              className="flex size-8 items-center justify-center rounded-full border border-border bg-popover shadow-xs/5"
            >
              <ProviderIcon id={id} />
            </span>
          ))}
        </span>
        <span className="text-2xs text-muted-foreground">Your agents</span>
      </span>
      <Line />
      <Stop {...to} />
    </span>
  );
}

const Stop = ({ icon, label, lit }: End) => (
  <span className="flex w-20 min-w-0 flex-col items-center gap-1.5">
    <span
      className={cn(
        "flex size-10 items-center justify-center rounded-lg border bg-popover shadow-xs/5 [&_svg]:size-5",
        lit ? "border-primary/50 text-primary" : "border-border text-foreground/80",
      )}
    >
      {icon}
    </span>
    <span className="text-2xs whitespace-nowrap text-muted-foreground">{label}</span>
  </span>
);

const Line = () => <span className="mt-5 h-px min-w-3 flex-1 bg-border" />;

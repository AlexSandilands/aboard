// The board behind the guide, as a new install has it: the same frame, columns and lanes, with nothing to do in them.
import { BRAND, TASK_STATUSES } from "@repo/contracts";
import {
  ArrowUpDownIcon,
  BarChart3Icon,
  BellIcon,
  ChevronRightIcon,
  ChevronsDownUpIcon,
  FolderPlusIcon,
  InboxIcon,
  ListChecksIcon,
  ListFilterIcon,
  MoonIcon,
  PanelLeftIcon,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
  SquarePenIcon,
  SunIcon,
  XIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import { ProjectMonogram } from "~/components/project/ProjectMonogram";
import { SailIcon } from "~/components/sail/SailIcon";
import { CopyButton } from "~/components/settings/shell/settingsLayout";
import { SidebarStageBackdrop } from "~/components/SidebarStageBackdrop";
import { Button } from "~/components/ui/button";
import { Kbd } from "~/components/ui/kbd";
import { useTheme } from "~/hooks/useTheme";
import { cn } from "~/lib/utils";
import { lanesOf } from "./projects";
import { firstPrompt } from "./End";
import { missing, type Mock, openGuide, setMock, suggestsSetup, useMock } from "./state";
import { STEPS } from "./steps";

/** The app's own (BoardLane.tsx), copied as importing it brings the whole board along. */
const BOARD_GRID_CLASS_NAME =
  "grid grid-cols-[repeat(5,minmax(240px,1fr))] gap-3 ps-(--workspace-gutter-start) pe-(--workspace-gutter-end)";

export function Board() {
  const mock = useMock();
  const { resolvedTheme, setTheme } = useTheme();
  const lanes = lanesOf(mock.projects);
  const sailing = mock.marks.sail === "done";
  return (
    <div className="flex h-full">
      <aside className="flex w-64 shrink-0 flex-col border-e bg-sidebar surface-grain text-sidebar-foreground max-md:hidden">
        <div className="stage-ink relative flex h-(--workspace-topbar-height) shrink-0 items-center gap-1.5 ps-2 pe-2">
          <SidebarStageBackdrop />
          <Quiet label="Hide sidebar" className="relative z-10 text-[var(--stage-ink)]">
            <PanelLeftIcon />
          </Quiet>
          <span className="relative z-10 text-sm font-medium tracking-tight text-[var(--stage-ink)]">{BRAND.name}</span>
        </div>
        <div className="relative z-[1] flex items-center gap-1 p-(--sidebar-content-inset)">
          <span className="flex h-8 flex-1 items-center gap-2 px-2 text-sm font-medium text-sidebar-muted-foreground">
            <SearchIcon className="size-4 text-(--sidebar-icon-color)" />
            Search
          </span>
          <Quiet label="Filter by project">
            <ListFilterIcon />
          </Quiet>
          <Quiet label="Add project">
            <FolderPlusIcon />
          </Quiet>
          <Quiet label="New task">
            <SquarePenIcon />
          </Quiet>
        </div>
        <div className="flex-1 px-(--sidebar-content-inset)">
          <h2 className="px-2 pb-1 text-xs font-medium text-sidebar-muted-foreground/80">Projects</h2>
          {lanes.map((name) => (
            <div
              key={name}
              className="flex h-8 items-center gap-2 rounded-md px-2.5 text-sm font-medium text-sidebar-muted-foreground"
            >
              <Icon name={name} />
              {name}
            </div>
          ))}
        </div>
        <div className="flex gap-1 px-(--sidebar-content-inset) py-1">
          <Quiet label="Settings" onClick={() => setMock({ settings: "general" })} dot={missing(mock).length > 0}>
            <SettingsIcon />
          </Quiet>
          <Quiet label="Stats">
            <BarChart3Icon />
          </Quiet>
          <Quiet label="Switch theme" onClick={() => setTheme(resolvedTheme === "dark" ? "light" : "dark")}>
            {resolvedTheme === "dark" ? <SunIcon /> : <MoonIcon />}
          </Quiet>
        </div>
      </aside>
      <main className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-(--workspace-topbar-height) shrink-0 items-center gap-1.5 ps-(--workspace-gutter-start) pe-(--workspace-gutter-end)">
          <h1 className="text-sm font-medium">Board</h1>
          <span className="flex-1" />
          {suggestsSetup(mock) ? <SetUp mock={mock} /> : null}
          <Quiet label="New general task">
            <InboxIcon />
          </Quiet>
          <Quiet label="Notifications">
            <BellIcon />
          </Quiet>
          <Quiet label="Filter">
            <ListFilterIcon />
          </Quiet>
          <Quiet
            label="Settings"
            className="md:hidden"
            onClick={() => setMock({ settings: "general" })}
            dot={missing(mock).length > 0}
          >
            <SettingsIcon />
          </Quiet>
          <Button variant="outline" size="sm" className="max-sm:hidden">
            <SearchIcon />
            Search
            <Kbd>Ctrl+K</Kbd>
          </Button>
        </header>
        <div className="min-h-0 flex-1 overflow-auto bg-background surface-grain bg-local">
          <div className="min-w-min">
            <div className={cn(BOARD_GRID_CLASS_NAME, "h-9 items-center border-b border-border/65")}>
              {TASK_STATUSES.map(({ value, label }) => (
                <div key={value} className="flex items-center gap-2 px-1 text-xs font-medium text-muted-foreground">
                  {label}
                  <span className="text-muted-foreground/60 tabular-nums">0</span>
                  <span className="ms-auto flex gap-2 opacity-70 [&_svg]:size-3.5">
                    <ArrowUpDownIcon />
                    <ChevronsDownUpIcon />
                  </span>
                </div>
              ))}
            </div>
            {lanes.map((name) => (
              <section key={name} aria-label={name} className="border-b border-border/40 pt-1.5 pb-3">
                <header className="sticky left-0 flex h-8 w-fit items-center gap-1.5 ps-(--workspace-gutter-start) pe-2">
                  <ChevronRightIcon className="size-3.5 rotate-90 text-muted-foreground" />
                  <Icon name={name} />
                  <h2 className="text-sm font-medium text-foreground/90">{name}</h2>
                  <span className="ms-1 text-2xs text-muted-foreground/70 tabular-nums">0 · 0 · 0 · 0 · 0</span>
                  <span
                    className={cn(
                      "ms-1 inline-flex h-5 items-center gap-1 rounded-full border px-2 text-2xs [&_svg]:size-3",
                      sailing && name !== "General"
                        ? "border-primary/50 text-foreground"
                        : "border-border/60 text-muted-foreground/60",
                    )}
                  >
                    <SailIcon />
                    Sail
                  </span>
                </header>
                <div className="mt-1 ps-(--workspace-gutter-start)">
                  <span className="flex h-8 items-center gap-1 px-2 text-xs font-medium text-muted-foreground">
                    <PlusIcon className="size-3.5" />
                    Add task
                  </span>
                </div>
              </section>
            ))}
          </div>
          {mock.guide ? null : <Empty />}
        </div>
      </main>
    </div>
  );
}

/** The board with no task yet, once the guide is out of the way: what to do, instead of nothing. */
function Empty() {
  const mock = useMock();
  const connected = mock.marks.agents === "done";
  return (
    <div className="sticky left-0 flex flex-col items-center gap-3 px-4 py-14 text-center">
      <p className="text-sm font-medium text-foreground/90">No tasks yet</p>
      {connected ? (
        <>
          <p className="text-sm text-muted-foreground">Paste this to one of your agents. Its task shows up here.</p>
          <div className="flex max-w-lg items-center gap-1 rounded-lg border border-border/60 bg-muted/40 py-1 ps-3 pe-1 text-start font-mono text-xs">
            <span className="flex-1 py-1">{firstPrompt(mock)}</span>
            <CopyButton text={firstPrompt(mock)} label="Copy" />
          </div>
        </>
      ) : (
        <>
          <p className="text-sm text-muted-foreground">Your agents add them, once they're connected.</p>
          <Button size="sm" variant="outline" onClick={() => openGuide()}>
            Open the setup guide
          </Button>
        </>
      )}
    </div>
  );
}

/** The board's own word that much is missing, for someone who closed the guide or never saw it. The X is for good. */
function SetUp({ mock }: { mock: Mock }) {
  const left = missing(mock).filter((id) => id !== "backup");
  return (
    <span className="me-1 inline-flex h-7 shrink-0 items-center rounded-md border border-primary/30 bg-primary/8 pe-0.5 text-xs font-medium">
      <button
        type="button"
        title={`Not set up yet: ${left.map((id) => STEPS[id].name).join(", ")}`}
        onClick={() => openGuide()}
        className="flex h-full cursor-pointer items-center gap-1.5 rounded-md ps-2 pe-1.5 text-foreground/90 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      >
        <ListChecksIcon aria-hidden className="size-3.5 text-primary" />
        {mock.path === null ? (
          "Set up"
        ) : (
          <>
            {/* The longer words would push Settings off a narrow phone. */}
            <span className="sm:hidden">Set up</span>
            <span className="max-sm:hidden">Finish setup</span>
          </>
        )}
      </button>
      <Button
        variant="ghost-muted"
        size="icon-micro"
        aria-label="Dismiss. The guide stays in Settings"
        title="Dismiss. The guide stays in Settings"
        onClick={() => setMock({ dismissed: true })}
      >
        <XIcon />
      </Button>
    </span>
  );
}

const Icon = ({ name }: { name: string }) => (
  <ProjectMonogram
    text={name === "General" ? "GL" : name.slice(0, 2).toUpperCase()}
    color={name === "General" ? "emerald" : "blue"}
  />
);

function Quiet({
  label,
  children,
  className,
  onClick,
  dot = false,
}: {
  label: string;
  children: ReactNode;
  className?: string;
  onClick?: () => void;
  dot?: boolean;
}) {
  return (
    <Button
      variant="ghost-muted"
      size="icon-sm"
      aria-label={dot ? `${label}, some of it not set up yet` : label}
      title={label}
      className={cn("relative", className)}
      onClick={onClick}
    >
      {children}
      {dot ? <span aria-hidden className="absolute top-1 right-1 size-1.5 rounded-full bg-warning" /> : null}
    </Button>
  );
}

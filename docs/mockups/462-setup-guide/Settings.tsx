// Settings with its marks: a dot beside a page that isn't set up yet, a line at the top of the page saying what is
// missing, and the guide's own row on General. The pages have the parts that matter here, not all they have in the app.
import {
  BotIcon,
  BookOpenIcon,
  ChevronsUpDownIcon,
  DatabaseBackupIcon,
  FolderIcon,
  GaugeIcon,
  GitBranchIcon,
  KeyboardIcon,
  LayersIcon,
  ListTodoIcon,
  type LucideIcon,
  OrbitIcon,
  PaletteIcon,
  SearchIcon,
  SendIcon,
  SettingsIcon,
  SquareKanbanIcon,
  XIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useRef } from "react";
import { SailIcon } from "~/components/sail/SailIcon";
import { ProviderIcon } from "~/components/settings/agents/ProviderIcon";
import {
  SettingsGroup,
  SettingsNote,
  SettingsRow,
  SettingsSection,
  StatusDot,
} from "~/components/settings/shell/settingsLayout";
import { Button } from "~/components/ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "~/components/ui/menu";
import { Switch } from "~/components/ui/switch";
import { cn } from "~/lib/utils";
import { Segments } from "./GuideWindow";
import { lanesOf, repositoryOf } from "./projects";
import {
  disconnect,
  foundAgents,
  type Mock,
  missing,
  openGuide,
  openStep,
  PAGE_OF,
  PATH_NAMES,
  type PageId,
  setAutos,
  setMock,
  type StepId,
  stepsOf,
  useMock,
} from "./state";
import { ACCOUNT, AGENTS, AtOnceRow, autosOf, GetIt, Status, STEPS } from "./steps";

const GROUPS: Array<{ label: string; pages: Array<[PageId, string, LucideIcon]> }> = [
  {
    label: "App",
    pages: [
      ["general", "General", SettingsIcon],
      ["appearance", "Appearance", PaletteIcon],
      ["keybindings", "Keybindings", KeyboardIcon],
    ],
  },
  {
    label: "Workflow",
    pages: [
      ["projects", "Projects", FolderIcon],
      ["tasks", "Tasks", ListTodoIcon],
      ["source-control", "Source control & issues", GitBranchIcon],
    ],
  },
  {
    label: "Agents",
    pages: [
      ["providers", "Providers", BotIcon],
      ["models", "Models", LayersIcon],
      ["skills", "Skills", BookOpenIcon],
      ["handoffs", "Custom hand-offs", SendIcon],
    ],
  },
  {
    label: "Sail",
    pages: [
      ["automations", "Automations", SailIcon],
      ["agent-controls", "Agent controls", GaugeIcon],
    ],
  },
  {
    label: "Server",
    pages: [
      ["cortex", "Cortex", OrbitIcon],
      ["boards", "Boards", SquareKanbanIcon],
      ["backups", "Backups", DatabaseBackupIcon],
    ],
  },
];

/** The pages there are: Models and Skills come once an agent is connected, as in the app. */
const groupsOf = ({ marks }: Mock) =>
  GROUPS.map((group) => ({
    ...group,
    pages: group.pages.filter(([id]) => marks.agents === "done" || (id !== "models" && id !== "skills")),
  }));

const close = () => setMock({ settings: null });

export function Settings({ page }: { page: PageId }) {
  const mock = useMock();
  const groups = groupsOf(mock);
  const marked = new Set(missing(mock).map((id) => PAGE_OF[id]));
  const group = groups.find(({ pages }) => pages.some(([id]) => id === page))!;
  const label = group.pages.find(([id]) => id === page)![1];
  const step = missing(mock).find((id) => PAGE_OF[id] === page);
  const popup = useRef<HTMLDivElement>(null);
  useEffect(() => {
    popup.current?.focus();
    // The guide opened from here is on top, and takes Escape first.
    const onKey = (event: KeyboardEvent) =>
      event.key === "Escape" && !event.defaultPrevented && !useMock.getState().guide && close();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return (
    <div className="absolute inset-0 z-30 flex items-center justify-center bg-black/32 backdrop-blur-sm sm:p-6 lg:p-10">
      <div
        ref={popup}
        role="dialog"
        aria-modal
        aria-label="Settings"
        tabIndex={-1}
        className="relative flex size-full min-h-0 overflow-hidden bg-background text-foreground outline-none sm:max-h-[60rem] sm:max-w-[80rem] sm:rounded-2xl sm:border sm:shadow-2xl/40"
      >
        <nav
          aria-label="Settings"
          className="flex w-60 shrink-0 flex-col overflow-y-auto border-e bg-sidebar pb-3 text-sidebar-foreground max-md:w-14 max-sm:hidden"
        >
          <span className="flex h-12 shrink-0 items-center gap-2 px-4.5 text-sm font-medium text-sidebar-muted-foreground">
            <SearchIcon className="size-4 shrink-0 text-(--sidebar-icon-color)" />
            <span className="max-md:hidden">Search settings</span>
          </span>
          {groups.map(({ label: heading, pages }, index) => (
            <div key={heading} className="px-(--sidebar-content-inset)">
              <h2
                className={cn(
                  "px-(--sidebar-row-content-inset) pb-1 text-xs font-medium text-sidebar-muted-foreground/80 max-md:hidden",
                  index > 0 && "pt-4",
                )}
              >
                {heading}
              </h2>
              <ul className={cn("flex flex-col gap-1", index > 0 && "max-md:mt-2 max-md:border-t max-md:pt-2")}>
                {pages.map(([id, name, Icon]) => (
                  <li key={id}>
                    <button
                      type="button"
                      aria-current={id === page ? "page" : undefined}
                      title={marked.has(id) ? `${name}: not set up yet` : name}
                      onClick={() => setMock({ settings: id })}
                      className={cn(
                        "relative flex h-8 w-full cursor-pointer items-center gap-(--sidebar-control-gap) rounded-(--control-radius) px-(--sidebar-row-content-inset) text-left text-sm font-medium text-sidebar-muted-foreground/80 outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                        id === page && "bg-sidebar-row-selected text-sidebar-foreground",
                      )}
                    >
                      <Icon className="size-4 shrink-0" />
                      <span className="truncate max-md:sr-only">{name}</span>
                      {marked.has(id) ? (
                        <StatusDot
                          tone="warning"
                          label="Not set up yet"
                          className="ms-auto max-md:absolute max-md:top-1 max-md:right-1 max-md:size-1.5"
                        />
                      ) : null}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </nav>
        <div className="flex min-w-0 flex-1 flex-col">
          <header className="flex h-12 shrink-0 items-center gap-2 border-b ps-5 pe-2 text-sm font-medium max-sm:ps-4">
            <PagePicker groups={groups} page={page} label={label} marked={marked} />
            <span className="text-muted-foreground max-sm:hidden">{group.label}</span>
            <span aria-hidden className="text-muted-foreground/60 max-sm:hidden">
              /
            </span>
            <span className="max-sm:hidden">{label}</span>
            <Button size="icon-sm" variant="ghost" className="ms-auto" aria-label="Close" onClick={close}>
              <XIcon />
            </Button>
          </header>
          <div className="min-h-0 flex-1 overflow-y-auto bg-background surface-grain bg-local">
            <div className="mx-auto w-full max-w-4xl space-y-8 px-4 pt-4 pb-24 sm:px-6">
              {step ? <NotSetUp id={step} mock={mock} /> : null}
              <Page page={page} mock={mock} />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/** The page list on a phone, where the rail has no room. */
function PagePicker({
  groups,
  page,
  label,
  marked,
}: {
  groups: ReturnType<typeof groupsOf>;
  page: PageId;
  label: string;
  marked: ReadonlySet<PageId>;
}) {
  return (
    <div className="sm:hidden">
      <Menu>
        <MenuTrigger render={<Button variant="outline" size="sm" aria-label={`Page: ${label}`} />}>
          {label}
          {marked.size > 0 ? <StatusDot tone="warning" label="Some pages aren't set up yet" /> : null}
          <ChevronsUpDownIcon className="size-3.5 opacity-60" />
        </MenuTrigger>
        <MenuPopup align="start" className="min-w-56">
          <MenuRadioGroup value={page} onValueChange={(next: PageId) => setMock({ settings: next })}>
            {groups.map((group) => (
              <MenuGroup key={group.label}>
                <MenuGroupLabel>{group.label}</MenuGroupLabel>
                {group.pages.map(([id, name]) => (
                  <MenuRadioItem key={id} value={id} closeOnClick>
                    <span className="flex items-center gap-2">
                      {name}
                      {marked.has(id) ? <StatusDot tone="warning" label="Not set up yet" /> : null}
                    </span>
                  </MenuRadioItem>
                ))}
              </MenuGroup>
            ))}
          </MenuRadioGroup>
        </MenuPopup>
      </Menu>
    </div>
  );
}

/** What a page lacks, at its top, with the guide's one step for it. */
function NotSetUp({ id, mock }: { id: StepId; mock: Mock }) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border border-warning/32 bg-warning/6 px-3 py-2.5 sm:px-4">
      <p className="flex min-w-0 flex-1 basis-64 items-baseline gap-2 text-sm">
        <StatusDot tone="warning" label="" className="translate-y-px" />
        <span>
          <span className="font-medium">Not set up yet.</span>{" "}
          <span className="text-muted-foreground">{STEPS[id].without(mock)}</span>
        </span>
      </p>
      <span className="flex gap-1.5">
        <Button
          size="sm"
          variant="ghost-muted"
          onClick={() => setMock((m) => ({ quiet: { ...m.quiet, [id]: true } }))}
        >
          Don't remind me
        </Button>
        <Button size="sm" variant="outline" onClick={() => openStep(id, "settings")}>
          Set up
        </Button>
      </span>
    </div>
  );
}

function GuideRow({ mock }: { mock: Mock }) {
  const { path, marks } = mock;
  const steps = stepsOf(mock);
  const left = steps.filter((id) => marks[id] !== "done");
  const started = path !== null;
  return (
    <SettingsSection title="Setup">
      <SettingsRow
        title="Setup guide"
        description={
          !started
            ? "A few short steps, from connecting your agents to your first task."
            : left.length === 0
              ? "Every step is done. Open it to change how you use the board."
              : `Still to do: ${left.map((id) => STEPS[id].name).join(", ")}.`
        }
        status={
          started ? (
            <span className="flex items-center gap-2.5 pt-1">
              <Segments steps={steps} mock={mock} at="" className="w-24" />
              {steps.length - left.length} of {steps.length} done
            </span>
          ) : undefined
        }
        control={
          <Button size="sm" variant="outline" onClick={() => openGuide()}>
            {!started ? "Start" : left.length === 0 ? "Open" : "Continue"}
          </Button>
        }
      />
      {started ? (
        <SettingsRow
          title={PATH_NAMES[path]}
          description="How you use the board. Changing it asks only for what is missing."
          control={
            <Button size="sm" variant="ghost-muted" className="max-sm:-ms-2.5" onClick={() => openGuide("choose")}>
              Change
            </Button>
          }
        />
      ) : null}
    </SettingsSection>
  );
}

const Fixed = ({ label, on = true }: { label: string; on?: boolean }) => <Switch aria-label={label} defaultChecked={on} />;

function Page({ page, mock }: { page: PageId; mock: Mock }): ReactNode {
  const { marks, connected, atOnce, repository, facts, autos, projects, t3Connected } = mock;
  const sailOn = marks.sail === "done";
  switch (page) {
    case "general":
      return (
        <>
          <GuideRow mock={mock} />
          <SettingsSection title="Board">
            <SettingsRow
              title="Scroll to a task when opening it"
              description="Slide the board to the card. Off, only the panel opens."
              control={<Fixed label="Scroll to a task" />}
            />
          </SettingsSection>
          <SettingsSection title="Notifications">
            <SettingsRow
              title="An agent needs you"
              description="It's waiting on you, asks for something, or its review got stuck."
              control={<Fixed label="An agent needs you" />}
            />
            <SettingsRow
              title="Pull requests"
              description="Checks fail, someone asks for changes, or one is ready for your approval."
              control={<Fixed label="Pull requests" />}
            />
          </SettingsSection>
        </>
      );
    case "providers":
      return (
        <SettingsSection title="Providers">
          {AGENTS.map(({ id, name, version }) => {
            const on = connected[id];
            const found = foundAgents(mock).includes(id);
            return (
              <SettingsRow
                key={id}
                title={
                  <span className="flex items-center gap-2.5">
                    <ProviderIcon id={id} />
                    {name}
                  </span>
                }
                status={
                  !found ? (
                    <Status tone="muted">Not installed</Status>
                  ) : on ? (
                    <Status tone="success">{`Connected to the board · v${version}`}</Status>
                  ) : (
                    <Status tone="muted">{`Off · v${version} found`}</Status>
                  )
                }
                control={!found ? <GetIt id={id} name={name} /> :
                  <Switch
                    aria-label={name}
                    checked={on}
                    onCheckedChange={() => {
                      if (on) return disconnect(id);
                      // Ticked already in the step, which says what it writes and asks.
                      setMock({ picked: { ...connected, [id]: true } });
                      openStep("agents", "settings");
                    }}
                  />
                }
              />
            );
          })}
          <SettingsRow
            title={
              <span className="flex items-center gap-2.5">
                <ProviderIcon id="t3-code" />
                T3 Code
              </span>
            }
            status={
              !facts.t3 ? (
                <Status tone="muted">Not installed</Status>
              ) : t3Connected ? (
                <Status tone="success">Connected</Status>
              ) : (
                <Status tone="muted">Off · Running</Status>
              )
            }
            control={
              !facts.t3 ? (
                <GetIt id="t3-code" name="T3 Code" />
              ) : (
                <Switch
                  aria-label="T3 Code"
                  checked={t3Connected}
                  onCheckedChange={() => (t3Connected ? setMock({ t3Connected: false }) : openStep("agents", "settings"))}
                />
              )
            }
          />
        </SettingsSection>
      );
    case "source-control":
      return (
        <SettingsSection title="GitHub">
          <SettingsRow
            title={facts.gh || marks.github === "done" ? `Using gh as ${ACCOUNT}` : "Using gh"}
            description="Pull requests are read, reviewed and merged with this account."
            status={
              facts.gh || marks.github === "done" ? (
                <Status tone="success">Signed in</Status>
              ) : (
                <Status tone="warning">Not signed in</Status>
              )
            }
          />
          <SettingsRow
            title="Keep pull requests up to date"
            description="Checks their state, checks and reviews every 2 minutes."
            control={<Fixed label="Keep pull requests up to date" />}
          />
        </SettingsSection>
      );
    case "projects":
      return (
        <SettingsSection title="Projects">
          {lanesOf(projects).map((name) => (
            <SettingsRow
              key={name}
              title={name}
              description={name === "General" ? "Work that isn't code" : (repositoryOf(name) ?? "No git repository")}
            />
          ))}
          <SettingsRow title="Add project" control={
              <Button size="sm" variant="outline" onClick={() => openStep("project", "settings")}>
                Add…
              </Button>
            } />
        </SettingsSection>
      );
    case "automations":
      return (
        <>
          <SettingsGroup>
            <SettingsRow
              title={
                <span className="flex items-center gap-2">
                  <StatusDot tone={sailOn ? "success" : "muted"} label="" />
                  {sailOn ? "Sail is on" : "Nothing is on"}
                </span>
              }
              description={
                sailOn
                  ? `Up to ${atOnce} ${atOnce === 1 ? "agent" : "agents"} at once`
                  : "Sail does nothing until you switch an automation on."
              }
              control={
                <Button size="sm" variant="ghost-muted" onClick={() => setMock({ settings: "agent-controls" })}>
                  Agent controls
                </Button>
              }
            />
          </SettingsGroup>
          <SettingsSection title="Automations">
            {autosOf("hands_off").map((name) => (
              <SettingsRow
                key={name}
                title={name}
                status={autos.includes(name) ? "On" : "Off"}
                control={
                  <Switch
                    aria-label={name}
                    checked={autos.includes(name)}
                    onCheckedChange={(on) => setAutos(on ? [...autos, name] : autos.filter((one) => one !== name))}
                  />
                }
              />
            ))}
          </SettingsSection>
        </>
      );
    case "agent-controls":
      return (
        <SettingsSection title="Agent controls">
          <AtOnceRow
            value={atOnce}
            description="How many Sail may have going together. More finish sooner and use up your plan's limits faster."
          />
        </SettingsSection>
      );
    case "backups":
      return (
        <SettingsSection title="Status">
          {marks.backup === "done" ? (
            <SettingsRow
              title={repository}
              status={<Status tone="success">Backed up just now</Status>}
              description="Every hour. You can go back to any earlier day."
            />
          ) : (
            <SettingsRow
              title="Nothing is backed up"
              description="Your boards are only on this computer. If its disk fails, they're gone."
              control={
                <Button size="sm" onClick={() => openStep("backup", "settings")}>
                  Connect GitHub…
                </Button>
              }
            />
          )}
        </SettingsSection>
      );
    default:
      return (
        <SettingsGroup>
          <SettingsNote>This page stays as it is, so the mockup leaves it out.</SettingsNote>
        </SettingsGroup>
      );
  }
}


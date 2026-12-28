// The guide's steps. Each is the part its Settings page has, for this computer alone, with its own button to go on.
import { AUTOMATION_SETS } from "@repo/contracts";
import {
  CheckIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  FolderGit2Icon,
  FolderIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import { ProviderIcon } from "~/components/settings/agents/ProviderIcon";
import {
  CommandSnippet,
  SettingsGroup,
  SettingsRow,
  StatusDot,
  type StatusTone,
  UnitInput,
} from "~/components/settings/shell/settingsLayout";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "~/components/ui/collapsible";
import { Input } from "~/components/ui/input";
import { Switch } from "~/components/ui/switch";
import { cn } from "~/lib/utils";
import { Frame } from "./Frame";
import { FOLDERS } from "./projects";
import {
  type AgentId,
  connectPicked,
  foundAgents,
  goOn,
  lookAgain,
  type Mock,
  openStep,
  setAutos,
  setMock,
  settle,
  type StepId,
  useMock,
} from "./state";

export const ACCOUNT = "robin-hale";

export const Status = ({ tone, children }: { tone: StatusTone; children: string }) => (
  <span className="flex items-center gap-1.5">
    <StatusDot tone={tone} label={children} />
    {children}
  </span>
);

/** Runs `then` after a moment, as the real thing would take one. */
function useWait() {
  const [busy, setBusy] = useState(false);
  return {
    busy,
    wait: (then: () => void, ms = 900) => {
      setBusy(true);
      setTimeout(() => {
        setBusy(false);
        then();
      }, ms);
    },
  };
}

// ---- Agents (Settings › Providers)

export const AGENTS: Array<{ id: AgentId; name: string; version: string; config: string; skills: string }> = [
  { id: "claude-code", name: "Claude Code", version: "2.1.346", config: "~/.claude.json", skills: "~/.claude/skills" },
  { id: "codex", name: "Codex", version: "0.151.0", config: "~/.codex/config.toml", skills: "~/.codex/skills" },
  {
    id: "antigravity",
    name: "Antigravity",
    version: "1.5.24",
    config: "~/.gemini/config/mcp_config.json",
    skills: "~/.gemini/config/skills",
  },
];

/** Every agent the board works with, on this computer or not, so it also says what there is. */
function AgentsStep() {
  const mock = useMock();
  const { picked, connected } = mock;
  const { busy, wait } = useWait();
  const found = foundAgents(mock);
  const done = AGENTS.some(({ id }) => connected[id]);
  // Ticked and not connected yet: what the button would write for, now or later.
  const chosen = AGENTS.filter(({ id }) => found.includes(id) && picked[id] && !connected[id]);
  return (
    <Frame
      id="agents"
      title="Connect your agents"
      line={
        found.length > 0
          ? "Once connected, they can read and update your tasks. One is enough to start."
          : "None of these is on this computer yet. Install one and sign in to it, then look again."
      }
      primary={
        found.length === 0
          ? { label: "Look again", busy, onClick: () => wait(lookAgain) }
          : done && chosen.length === 0
            ? { label: "Continue", onClick: () => goOn("agents", "done") }
            : {
                label:
                  chosen.length === 0
                    ? "Connect agents"
                    : `Connect ${chosen.length === 1 ? chosen[0]?.name : `${chosen.length} agents`}`,
                disabled: chosen.length === 0,
                busy,
                onClick: () => wait(connectPicked, 1300),
              }
      }
    >
      <SettingsGroup>
        {AGENTS.map(({ id, name, version }) => (
          <SettingsRow
            key={id}
            title={
              <span className="flex items-center gap-2.5">
                <ProviderIcon id={id} className="size-4.5" />
                {name}
              </span>
            }
            status={
              !found.includes(id) ? (
                <Status tone="muted">Not installed</Status>
              ) : connected[id] ? (
                <Status tone="success">Connected to the board</Status>
              ) : (
                <Status tone="muted">{`Signed in · v${version}`}</Status>
              )
            }
            control={
              !found.includes(id) ? (
                <GetIt id={id} name={name} />
              ) : connected[id] ? (
                <CheckIcon aria-hidden className="size-4 text-success" />
              ) : (
                <Switch
                  aria-label={`Connect ${name}`}
                  checked={picked[id]}
                  disabled={busy}
                  onCheckedChange={(on) => setMock((m) => ({ picked: { ...m.picked, [id]: on } }))}
                />
              )
            }
          />
        ))}
      </SettingsGroup>
      {chosen.length === 0 ? null : (
        <section className="space-y-2">
          <h3 className="text-xs font-medium text-foreground/80">What connecting adds</h3>
          <ul className="space-y-1.5 text-xs text-muted-foreground">
            {chosen.map(({ id, config, skills }) => (
              <li key={id} className="grid gap-x-4 gap-y-1.5 sm:grid-cols-2">
                <Written path={config}>the board's address</Written>
                <Written path={skills}>4 skills for using it</Written>
              </li>
            ))}
          </ul>
          <p className="text-xs text-muted-foreground">
            Nothing else on this computer changes. Switch an agent off in Settings to take both out again.
          </p>
        </section>
      )}
      <T3Row />
    </Frame>
  );
}

/** Its download page, then a look for it once the user is back. */
export function GetIt({ id, name }: { id: AgentId | "t3-code"; name: string }) {
  const pressed = useMock((m) => m.getting.includes(id));
  const { busy, wait } = useWait();
  return pressed ? (
    <Button size="sm" variant="outline" busy={busy} aria-label={`Look for ${name} again`} onClick={() => wait(lookAgain)}>
      Look again
    </Button>
  ) : (
    <Button
      size="sm"
      variant="outline"
      aria-label={`Get ${name}`}
      onClick={() => setMock((m) => ({ getting: [...m.getting, id] }))}
    >
      Get it
      <ExternalLinkIcon />
    </Button>
  );
}

const Written = ({ path, children }: { path: string; children: ReactNode }) => (
  <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
    <code className="font-mono text-foreground/90">{path}</code>
    {children}
  </span>
);

/** The one provider that isn't an agent itself: it runs them. Nothing waits for it. */
function T3Row() {
  const { facts, t3Connected: connected, path } = useMock();
  const [link, setLink] = useState("");
  const connect = () => link.trim() && setMock({ t3Connected: true });
  return (
    <SettingsGroup>
      <SettingsRow
        title={
          <span className="flex items-center gap-2.5">
            <ProviderIcon id="t3-code" className="size-4.5" />
            T3 Code
            <span className="text-xs font-normal text-muted-foreground">Optional</span>
          </span>
        }
        info={!facts.t3 || connected ? undefined :
          <ol className="list-decimal space-y-1 ps-4">
            <li>In T3 Code, open Settings → Connections.</li>
            <li>Create a link that allows “Operate tasks”.</li>
            <li>Paste it here.</li>
          </ol>
        }
        infoLabel="How to get a pairing link"
        description={
          path === "sail"
            ? "Runs your agents in threads. Sail's agents then work there, where you can watch them."
            : "Runs your agents in threads, which you can then start from a task."
        }
        status={
          !facts.t3 ? (
            <Status tone="muted">Not installed</Status>
          ) : connected ? (
            <Status tone="success">Connected</Status>
          ) : (
            <Status tone="muted">Running</Status>
          )
        }
        control={
          !facts.t3 ? (
            <GetIt id="t3-code" name="T3 Code" />
          ) : connected ? undefined : (
            <>
              <Input
                size="sm"
                className="min-w-0 flex-1 @min-[32rem]/settings-row:w-36"
                placeholder="Pairing link"
                aria-label="Pairing link"
                value={link}
                onChange={(event) => setLink(event.target.value)}
                onKeyDown={(event) => event.key === "Enter" && connect()}
              />
              <Button size="sm" variant="outline" disabled={!link.trim()} onClick={connect}>
                Connect
              </Button>
            </>
          )
        }
      />
    </SettingsGroup>
  );
}

// ---- GitHub (Settings › Source control & issues)

function GithubStep() {
  const { path, marks } = useMock();
  const done = marks.github === "done";
  const { busy, wait } = useWait();
  return (
    <Frame
      id="github"
      title={done ? "You're signed in to GitHub" : "Sign in to GitHub"}
      line={
        path === "sail"
          ? "Sail opens, reviews and merges pull requests as you, through GitHub's own command, gh."
          : "So each task can show its pull request, with its checks and reviews. The board reads them as you, through GitHub's own command, gh."
      }
      primary={
        done
          ? { label: "Continue", onClick: () => goOn("github", "done") }
          : { label: "I've signed in", busy, onClick: () => wait(() => settle("github")) }
      }
    >
      <SettingsGroup>
        <SettingsRow
          title="GitHub"
          status={
            done ? <Status tone="success">{`Signed in as ${ACCOUNT}`}</Status> : <Status tone="warning">Not signed in</Status>
          }
        >
          {done ? null : (
            <div className="mt-3 space-y-1.5">
              <p className="text-xs text-muted-foreground">Run this in a terminal on this computer:</p>
              <CommandSnippet command="gh auth login" />
            </div>
          )}
        </SettingsRow>
      </SettingsGroup>
    </Frame>
  );
}

// ---- Projects (Settings › Projects, Add project)

function ProjectStep() {
  const { path, projects } = useMock();
  const sail = path === "sail";
  const [picked, setPicked] = useState<string[]>([]);
  const { busy, wait } = useWait();
  return (
    <Frame
      id="project"
      title={projects.length > 0 ? "Add projects" : "Add your projects"}
      line={
        sail
          ? "Pick their folders on this computer. In a git repository, each task gets a copy of its own and your files stay as they are."
          : "Pick the folders you work in. Each gets a lane on the board, and its tasks show up there."
      }
      primary={
        projects.length > 0 && picked.length === 0
          ? { label: "Continue", onClick: () => goOn("project", "done") }
          : {
              label: picked.length === 0 ? "Add projects" : `Add ${picked.length === 1 ? picked[0] : `${picked.length} projects`}`,
              disabled: picked.length === 0,
              busy,
              onClick: () =>
                wait(() => {
                  const added = FOLDERS.map(({ name }) => name).filter((name) => picked.includes(name));
                  setMock({ projects: [...projects, ...added] });
                  goOn("project", "done");
                }, 600),
            }
      }
    >
      <div className="space-y-2">
        <label htmlFor="mock-folders" className="flex flex-col gap-1.5 text-xs font-medium text-foreground/80">
          Folders in
          <Input id="mock-folders" size="sm" font="mono" defaultValue="~/code" aria-label="Look for folders in" />
        </label>
        <SettingsGroup className="overflow-hidden">
          <div role="group" aria-label="Project folders" className="[&>*+*]:border-t [&>*+*]:border-border/50">
            {FOLDERS.map(({ name, repository }) => {
              const Icon = repository ? FolderGit2Icon : FolderIcon;
              const added = projects.includes(name);
              const on = added || picked.includes(name);
              return (
                <button
                  key={name}
                  type="button"
                  role="checkbox"
                  aria-checked={on}
                  disabled={added || busy}
                  onClick={() => setPicked(on ? picked.filter((one) => one !== name) : [...picked, name])}
                  className={cn(
                    "flex w-full items-center gap-3 px-3 py-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset sm:px-4",
                    !added ? "cursor-pointer hover:bg-muted/25" : "opacity-64",
                    on && !added && "bg-accent/60",
                  )}
                >
                  <span
                    aria-hidden
                    className={cn(
                      "flex size-4 shrink-0 items-center justify-center rounded border [&_svg]:size-3",
                      on ? "border-primary bg-primary text-primary-foreground" : "border-input bg-background",
                    )}
                  >
                    {on ? <CheckIcon /> : null}
                  </span>
                  <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium text-foreground">{name}</span>
                    <span className="block text-xs text-muted-foreground">
                      {added ? "Added already" : (repository ?? "No git repository")}
                      {sail && !repository ? ". Sail works in the folder itself, one task at a time" : ""}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        </SettingsGroup>
      </div>
    </Frame>
  );
}

// ---- Sail (Settings › Automations and Agent controls)

const TITLES: Record<string, string> = {
  start: "Start planned tasks",
  orchestrate: "Orchestrate",
  merge: "Merge ready PRs",
  review: "Review PRs",
  fix: "Fix PRs",
  archive: "Auto-archive Done",
};
/** The built-in automations' names, from what their keys say. */
const titleOf = (key: string) => Object.entries(TITLES).find(([word]) => key.includes(word))?.[1] ?? key;

/** The automations a set switches on, by name. */
export const autosOf = (set: Mock["set"]) => AUTOMATION_SETS[set].items.map(({ automation }) => titleOf(automation));

function SailStep() {
  const { set, atOnce, autos } = useMock();
  const wanted = autosOf(set);
  const done = wanted.length === autos.length && wanted.every((name) => autos.includes(name));
  const { busy, wait } = useWait();
  const items = AUTOMATION_SETS[set].items;
  return (
    <Frame
      id="sail"
      title="How much may Sail do?"
      line="It never merges into your main branch unless you switch that on yourself."
      primary={
        done
          ? { label: "Continue", onClick: () => goOn("sail", "done") }
          : {
              label: autos.length > 0 ? "Save" : "Turn on Sail",
              busy,
              onClick: () =>
                wait(() => {
                  setAutos(wanted);
                  goOn("sail", "done");
                }, 600),
            }
      }
    >
      <MissingForSail />
      <div role="radiogroup" aria-label="How much Sail does" className="grid gap-2 sm:grid-cols-2">
        {(["hands_off", "assist"] as const).map((id) => (
          <button
            key={id}
            type="button"
            role="radio"
            aria-label={AUTOMATION_SETS[id].label}
            aria-checked={set === id}
            onClick={() => setMock({ set: id })}
            className={cn(
              "flex cursor-pointer gap-3 rounded-lg border p-3 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
              set === id ? "border-primary bg-primary/5" : "border-border/60 hover:border-border hover:bg-accent/30",
            )}
          >
            <span
              aria-hidden
              className={cn(
                "mt-0.5 size-4 shrink-0 rounded-full border",
                set === id ? "border-[5px] border-primary bg-background" : "border-input bg-background",
              )}
            />
            <span className="space-y-1">
              <span className="block text-sm font-medium text-foreground">{AUTOMATION_SETS[id].label}</span>
              <span className="block text-xs leading-snug text-muted-foreground">{AUTOMATION_SETS[id].blurb}</span>
            </span>
          </button>
        ))}
      </div>
      <SettingsGroup>
        <AtOnceRow value={atOnce} />
        <Collapsible>
          <CollapsibleTrigger className="group flex min-h-10 w-full items-center gap-2 px-3 text-start text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset sm:px-4">
            <ChevronRightIcon
              aria-hidden
              className="size-3.5 transition-transform group-data-panel-open:rotate-90 motion-reduce:transition-none"
            />
            The {items.length} automations this switches on
          </CollapsibleTrigger>
          <CollapsiblePanel>
            <ul className="space-y-2 px-3 pb-3 ps-8.5 sm:ps-9.5">
              {items.map(({ automation, detail }) => (
                <li key={automation} className="text-xs text-muted-foreground">
                  <span className="font-medium text-foreground/90">{titleOf(automation)}.</span> {detail}
                </li>
              ))}
            </ul>
          </CollapsiblePanel>
        </Collapsible>
      </SettingsGroup>
    </Frame>
  );
}

/** The app's own limit (`maxConcurrent`). */
const MOST_AT_ONCE = 10;

/** Agent controls' own row, here because it is easy to miss there. */
export function AtOnceRow({ value, description }: { value: number; description?: string }) {
  const save = (next: number) => setMock({ atOnce: Math.min(MOST_AT_ONCE, Math.max(1, next)) });
  return (
    <SettingsRow
      title="Agents at once"
      description={description}
      control={
        <UnitInput
          unit={value === 1 ? "agent" : "agents"}
          aria-label="Agents at once"
          value={value}
          onChange={(event) => save(Number(event.target.value.replace(/\D/g, "")) || 1)}
          stepper={{ label: "agents at once", canUp: value < MOST_AT_ONCE, canDown: value > 1, onStep: (by) => save(value + by) }}
        />
      }
    />
  );
}

/** Sail can be switched on early, but says what it waits for. */
function MissingForSail() {
  const { marks, facts } = useMock();
  const agent = marks.agents !== "done";
  const project = marks.project !== "done";
  const github = marks.github !== "done" && !facts.gh;
  if (!agent && !project && !github) return null;
  return (
    <Alert variant="warning">
      <TriangleAlertIcon />
      <AlertDescription>
        <p>
          {agent || project ? (
            <>
              Sail starts nothing until it has {agent ? <ToStep id="agents">an agent</ToStep> : null}
              {agent && project ? " and " : null}
              {project ? <ToStep id="project">a project</ToStep> : null}.{" "}
            </>
          ) : null}
          {github ? (
            <>
              {agent || project ? "It" : "Sail"} can't open pull requests until you{" "}
              <ToStep id="github">sign in to GitHub</ToStep>.
            </>
          ) : null}
        </p>
      </AlertDescription>
    </Alert>
  );
}

const ToStep = ({ id, children }: { id: StepId; children: ReactNode }) => (
  <button
    type="button"
    className="cursor-pointer rounded-sm text-foreground underline underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-ring"
    onClick={() => openStep(id, "sail")}
  >
    {children}
  </button>
);

// ---- Backup (Settings › Backups, its Back up to GitHub window)

const KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleExampleExampleExampleExampleExample0 board-backup";

/** Not in the guide: only the Backups page opens it. */
function BackupStep() {
  const { marks, repository } = useMock();
  const [at, setAt] = useState<"address" | "key">("address");
  const [address, setAddress] = useState(repository);
  const { busy, wait } = useWait();
  const name = address.trim().replace(/^https?:\/\//, "").replace(/\/$/, "");
  if (marks.backup === "done") {
    return (
      <Frame
        id="backup"
        title="Your boards are backed up"
        line="Every board is saved again each hour. You can go back to any earlier day in Settings."
        primary={{ label: "Done", onClick: () => goOn("backup", "done") }}
      >
        <SettingsGroup>
          <SettingsRow title={repository} status={<Status tone="success">Backed up just now</Status>} />
        </SettingsGroup>
      </Frame>
    );
  }
  if (at === "key") {
    return (
      <Frame
        id="backup"
        title="Let the board write to it"
        line={
          <>
            It gets a key of its own for <span className="font-mono text-foreground/90">{name}</span>, which opens
            nothing else.
          </>
        }
        back={() => setAt("address")}
        primary={{
          label: busy ? "Backing up…" : "Back up now",
          busy,
          onClick: () => wait(() => settle("backup", { repository: name })),
        }}
      >
        <ol className="space-y-4">
          <Instruction number={1} title="Copy the key">
            <CommandSnippet command={KEY} />
          </Instruction>
          <Instruction number={2} title="Add it to the repository, with “Allow write access” ticked">
            <Button size="sm" variant="outline" className="self-start">
              Add a deploy key
              <ExternalLinkIcon />
            </Button>
          </Instruction>
        </ol>
      </Frame>
    );
  }
  return (
    <Frame
      id="backup"
      title="Back up your boards"
      line="They are only on this computer. Save them to a private GitHub repository of yours, every hour."
      primary={{ label: "Next", disabled: !/^github\.com\/[^/]+\/[^/]+$/.test(name), onClick: () => setAt("key") }}
    >
      <Button size="sm" variant="outline">
        New repository on GitHub
        <ExternalLinkIcon />
      </Button>
      <label htmlFor="mock-address" className="flex flex-col gap-1.5 text-sm font-medium">
        Its address
        <Input
          id="mock-address"
          placeholder="https://github.com/you/board-backup"
          value={address}
          onChange={(event) => setAddress(event.target.value)}
          onFocus={() => !address && setAddress(`https://github.com/${ACCOUNT}/board-backup`)}
        />
      </label>
    </Frame>
  );
}

function Instruction({ number, title, children }: { number: number; title: string; children: ReactNode }) {
  return (
    <li className="flex gap-3">
      <span
        aria-hidden
        className="flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-xs text-muted-foreground"
      >
        {number}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-2 text-sm">
        <span className="font-medium">{title}</span>
        {children}
      </div>
    </li>
  );
}

export const STEPS: Record<StepId, { name: string; without: (mock: Mock) => string; Step: () => ReactNode }> = {
  agents: { name: "Agents", without: () => "Your agents can't see the board yet.", Step: AgentsStep },
  github: {
    name: "GitHub",
    without: ({ path }) =>
      path === "sail" ? "Sail can't open or review pull requests yet." : "Tasks can't show their pull requests yet.",
    Step: GithubStep,
  },
  project: {
    name: "Projects",
    without: ({ path }) =>
      path === "sail" ? "Sail has no code to work on yet." : "Your first project is added when an agent logs a task in it.",
    Step: ProjectStep,
  },
  sail: { name: "Sail", without: () => "Sail won't start anything by itself yet.", Step: SailStep },
  backup: { name: "Backup", without: () => "Your boards are only on this computer.", Step: BackupStep },
};


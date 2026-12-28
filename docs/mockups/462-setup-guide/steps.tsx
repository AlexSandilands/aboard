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
  SettingsNote,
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
import { boardOf, FOLDERS, goneBoards } from "./boards";
import {
  type AgentId,
  bringBack,
  connectPicked,
  goOn,
  makesWay,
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
];

function AgentsStep() {
  const { facts, picked, connected, t3Connected, path } = useMock();
  const { busy, wait } = useWait();
  const done = AGENTS.some(({ id }) => connected[id]);
  // Ticked and not connected yet: what the button would write for, now or later.
  const chosen = AGENTS.filter(({ id }) => picked[id] && !connected[id]);
  if (!facts.agents) {
    return (
      <Frame
        id="agents"
        title="Connect your agents"
        line="No agent was found on this computer."
        primary={{
          label: "Look again",
          busy,
          onClick: () => wait(() => setMock((m) => ({ facts: { ...m.facts, agents: true } }))),
        }}
      >
        <SettingsGroup>
          <SettingsNote>
            Install Claude Code, Codex or Antigravity and sign in to it. Then look again.
          </SettingsNote>
        </SettingsGroup>
      </Frame>
    );
  }
  return (
    <Frame
      id="agents"
      title="Connect your agents"
      line="They were found on this computer. Once connected, they can read and update your tasks."
      primary={
        done && chosen.length === 0
          ? { label: "Continue", onClick: () => goOn("agents", "done") }
          : {
              label: chosen.length === 1 ? `Connect ${chosen[0]?.name}` : `Connect ${chosen.length || ""} agents`,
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
              connected[id] ? (
                <Status tone="success">Connected to the board</Status>
              ) : (
                <Status tone="muted">{`Signed in · v${version}`}</Status>
              )
            }
            control={
              connected[id] ? (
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
      {facts.t3 && done ? <T3Row connected={t3Connected} sail={path === "sail"} /> : null}
    </Frame>
  );
}

const Written = ({ path, children }: { path: string; children: ReactNode }) => (
  <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
    <code className="font-mono text-foreground/90">{path}</code>
    {children}
  </span>
);

/** Only where T3 Code runs on this computer. Nothing waits for it. */
function T3Row({ connected, sail }: { connected: boolean; sail: boolean }) {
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
        info={
          <ol className="list-decimal space-y-1 ps-4">
            <li>In T3 Code, open Settings → Connections.</li>
            <li>Create a link that allows “Operate tasks”.</li>
            <li>Paste it here.</li>
          </ol>
        }
        infoLabel="How to get a pairing link"
        description={
          sail
            ? "It runs here too. Connect it and Sail's agents work in its threads, where you can watch them."
            : "It runs here too. Connect it to start a thread from a task."
        }
        status={connected ? <Status tone="success">Connected</Status> : undefined}
        control={
          connected ? undefined : (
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

// ---- Project (Settings › Projects, Add project)

function ProjectStep() {
  const mock = useMock();
  const { path, projects, boards } = mock;
  const sail = path === "sail";
  // The projects that came back first, as their folders are what is asked for.
  const back = FOLDERS.filter(({ name }) => boardOf(name, mock));
  const folders = [...back, ...FOLDERS.filter((folder) => !back.includes(folder))];
  const [picked, setPicked] = useState<string | null>(null);
  const { busy, wait } = useWait();
  return (
    <Frame
      id="project"
      title={projects.length > 0 ? "Add a project" : boards.length > 0 ? "Give a project its folder" : "Add your first project"}
      line={
        boards.length > 0 && projects.length === 0
          ? `Your projects came back, but not their folders. Pick ${sail ? "one on this computer for Sail to work in" : "the one you're working on"}.`
          : sail
            ? "Pick its folder on this computer. In a git repository, each task gets a copy of its own and your files stay as they are."
            : "Pick the folder you're working in. It gets a lane on the board, and its tasks show up there."
      }
      primary={
        projects.length > 0 && picked === null
          ? { label: "Continue", onClick: () => goOn("project", "done") }
          : {
              label: picked ? `Add ${picked}` : "Add project",
              disabled: !picked,
              busy,
              onClick: () =>
                wait(() => {
                  if (picked) setMock({ projects: [...projects, picked] });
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
          <div role="radiogroup" aria-label="Project folder" className="[&>*+*]:border-t [&>*+*]:border-border/50">
            {folders.map(({ name, repository }) => {
              const board = boardOf(name, mock);
              const Icon = repository ? FolderGit2Icon : FolderIcon;
              const added = projects.includes(name);
              return (
                <button
                  key={name}
                  type="button"
                  role="radio"
                  aria-checked={picked === name}
                  disabled={added}
                  onClick={() => setPicked(name)}
                  className={cn(
                    "flex w-full items-center gap-3 px-3 py-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset sm:px-4",
                    !added ? "cursor-pointer hover:bg-muted/25" : "opacity-64",
                    picked === name && "bg-accent/60",
                  )}
                >
                  <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium text-foreground">{name}</span>
                    <span className="block text-xs text-muted-foreground">
                      {added
                        ? "Added already"
                        : (repository ??
                          (sail ? "No git repository, so Sail works in the folder itself, one task at a time" : "No git repository"))}
                      {board && !added ? ` · On your ${board} board` : ""}
                    </span>
                  </span>
                  {picked === name ? <CheckIcon aria-hidden className="size-4 shrink-0 text-primary" /> : null}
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
export function AtOnceRow({ value }: { value: number }) {
  const save = (next: number) => setMock({ atOnce: Math.min(MOST_AT_ONCE, Math.max(1, next)) });
  return (
    <SettingsRow
      title="Agents at once"
      description="How many Sail may have going together. More finish sooner and use up your plan's limits faster."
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

function BackupStep() {
  const mock = useMock();
  const { marks, repository, boards, back } = mock;
  // Opened from the first question, by someone who had a board before.
  const bringing = back.at(-1) === "choose";
  const done = marks.backup === "done";
  const gone = goneBoards(mock);
  // Opened on its own once backed up, it is for the boards left in the repository.
  const [at, setAt] = useState<"address" | "key" | "found">(
    done && back.length > 0 && gone.length > 0 ? "found" : "address",
  );
  const [address, setAddress] = useState(repository);
  const [left, setLeft] = useState<ReadonlySet<string>>(new Set());
  const { busy, wait } = useWait();
  const name = address.trim().replace(/^https?:\/\//, "").replace(/\/$/, "");
  const coming = gone.filter((board) => !left.has(board.name)).map((board) => board.name);

  if (done && at !== "found") {
    return (
      <Frame
        id="backup"
        title="Your boards are backed up"
        line="Every board is saved again each hour. You can go back to any earlier day in Settings."
        primary={{ label: "Continue", onClick: () => goOn("backup", "done") }}
      >
        <SettingsGroup>
          <SettingsRow
            title={repository}
            status={
              <Status tone="success">
                {boards.length > 0
                  ? `Backed up just now · ${boards.join(" and ")} came back`
                  : bringing
                    ? "Backed up just now · No other boards were in it"
                    : "Backed up just now"}
              </Status>
            }
          />
          {gone.length > 0 ? <GoneRow names={gone.map((board) => board.name)} onBring={() => setAt("found")} /> : null}
        </SettingsGroup>
      </Frame>
    );
  }
  if (at === "found") {
    return (
      <Frame
        id="backup"
        title="This repository has boards in it"
        line="Bring them back here? Each is added as a board, as it was last saved."
        later={() => goOn("backup", "done")}
        noBack
        primary={{
          label: `Bring back ${coming.length || ""} ${coming.length === 1 ? "board" : "boards"}`,
          disabled: coming.length === 0,
          busy,
          onClick: () =>
            wait(() => {
              bringBack(coming, autosOf("hands_off"));
              setAt("address");
            }),
        }}
      >
        <SettingsGroup>
          {gone.map(({ name: board, tasks }) => (
            <SettingsRow
              key={board}
              title={board}
              description={`${tasks} tasks · Saved yesterday`}
              control={
                <Switch
                  aria-label={`Bring back ${board}`}
                  checked={!left.has(board)}
                  onCheckedChange={(on) =>
                    setLeft((was) => {
                      const next = new Set(was);
                      if (on) next.delete(board);
                      else next.add(board);
                      return next;
                    })
                  }
                />
              }
            />
          ))}
        </SettingsGroup>
        <div className="space-y-1.5 text-xs text-muted-foreground">
          <p>
            {makesWay(mock)
              ? "The empty board you started with makes way for them, and its settings and automations are replaced by the backup's."
              : "The boards you have now stay, beside them."}
          </p>
          <p>Sail is paused on every board until you resume it, so nothing starts by itself.</p>
        </div>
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
          label: bringing ? "Look for boards" : busy ? "Backing up…" : "Back up now",
          busy,
          onClick: () =>
            wait(() => {
              // Backed up from here on, whatever is done with the boards in it.
              if (gone.length > 0) setAt("found");
              settle("backup", { repository: name });
            }),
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
      title={bringing ? "Bring your boards back" : "Back up your boards"}
      line={
        bringing
          ? "From the GitHub repository they were backed up to. This computer backs up there too from now on."
          : "They are only on this computer. Save them to a private GitHub repository of yours, every hour."
      }
      primary={{ label: "Next", disabled: !/^github\.com\/[^/]+\/[^/]+$/.test(name), onClick: () => setAt("key") }}
    >
      {bringing ? null : (
        <Button size="sm" variant="outline">
          New repository on GitHub
          <ExternalLinkIcon />
        </Button>
      )}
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

/** Boards left in the repository stay on offer, here and on Backups. */
export const GoneRow = ({ names, onBring }: { names: string[]; onBring: () => void }) => (
  <SettingsRow
    title={`${names.join(" and ")} can come back`}
    description={names.length === 1 ? "It is in the repository, but not here." : "They are in the repository, but not here."}
    control={
      <Button size="sm" variant="outline" onClick={onBring}>
        Bring back…
      </Button>
    }
  />
);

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
    name: "Project",
    without: ({ path, boards }) =>
      path === "sail"
        ? "Sail has no code to work on yet."
        : boards.length > 0
          ? "Your projects came back, but not their folders."
          : "Your first project is added when an agent logs a task in it.",
    Step: ProjectStep,
  },
  sail: { name: "Sail", without: () => "Sail won't start anything by itself yet.", Step: SailStep },
  backup: { name: "Backup", without: () => "Your boards are only on this computer.", Step: BackupStep },
};


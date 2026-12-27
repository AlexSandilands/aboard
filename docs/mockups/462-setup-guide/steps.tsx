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
import { type AgentId, goOn, openStep, setMock, settle, type StepId, useMock } from "./state";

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
  const { facts, picked, marks, t3Connected, path } = useMock();
  const { busy, wait } = useWait();
  const done = marks.agents === "done";
  const chosen = AGENTS.filter(({ id }) => picked[id]);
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
        done
          ? { label: "Continue", onClick: () => goOn("agents", "done") }
          : {
              label: chosen.length === 1 ? `Connect ${chosen[0]?.name}` : `Connect ${chosen.length || ""} agents`,
              disabled: chosen.length === 0,
              busy,
              onClick: () => wait(() => settle("agents"), 1300),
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
              done && picked[id] ? (
                <Status tone="success">Connected to the board</Status>
              ) : (
                <Status tone="muted">{`Signed in · v${version}`}</Status>
              )
            }
            control={
              done && picked[id] ? (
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
      {done || chosen.length === 0 ? null : (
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
  const done = useMock((m) => m.marks.github === "done");
  const { busy, wait } = useWait();
  return (
    <Frame
      id="github"
      title="Sign in to GitHub"
      line="Sail opens, reviews and merges pull requests as you, through GitHub's own command, gh."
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

export const FOLDERS = [
  { name: "storefront", repository: "github.com/acme/storefront" },
  { name: "billing-api", repository: "github.com/acme/billing-api" },
  { name: "recipes", repository: null },
];

function ProjectStep() {
  const { project, marks } = useMock();
  const done = marks.project === "done";
  const [picked, setPicked] = useState(project);
  const { busy, wait } = useWait();
  return (
    <Frame
      id="project"
      title="Add your first project"
      line="Pick its folder on this computer. Each task gets a copy of its own, so your files stay as they are."
      primary={
        done && picked === project
          ? { label: "Continue", onClick: () => goOn("project", "done") }
          : {
              label: picked ? `Add ${picked}` : "Add project",
              disabled: !picked,
              busy,
              onClick: () =>
                wait(() => {
                  setMock({ project: picked });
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
            {FOLDERS.map(({ name, repository }) => {
              const Icon = repository ? FolderGit2Icon : FolderIcon;
              return (
                <button
                  key={name}
                  type="button"
                  role="radio"
                  aria-checked={picked === name}
                  disabled={!repository}
                  onClick={() => setPicked(name)}
                  className={cn(
                    "flex w-full items-center gap-3 px-3 py-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset sm:px-4",
                    repository ? "cursor-pointer hover:bg-muted/25" : "opacity-64",
                    picked === name && "bg-accent/60",
                  )}
                >
                  <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium text-foreground">{name}</span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {repository ?? "No git repository, so Sail can't work in it"}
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

function SailStep() {
  const { set, atOnce, marks } = useMock();
  const done = marks.sail === "done";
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
          : { label: "Turn on Sail", busy, onClick: () => wait(() => goOn("sail", "done"), 600) }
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

/** Agent controls' own row, here because it is easy to miss there. */
export function AtOnceRow({ value }: { value: number }) {
  const save = (next: number) => setMock({ atOnce: Math.min(20, Math.max(1, next)) });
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
          stepper={{ label: "agents at once", canUp: value < 20, canDown: value > 1, onStep: (by) => save(value + by) }}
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
    onClick={() => openStep(id)}
  >
    {children}
  </button>
);

// ---- Backup (Settings › Backups, its Back up to GitHub window)

const KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleExampleExampleExampleExampleExample0 board-backup";
const OLD_BOARDS = [
  { name: "Main", line: "84 tasks · backed up yesterday" },
  { name: "Side projects", line: "19 tasks · backed up yesterday" },
];

function BackupStep() {
  const { marks, repository, facts, broughtBack } = useMock();
  const done = marks.backup === "done";
  const [at, setAt] = useState<"address" | "key" | "found">("address");
  const [address, setAddress] = useState(repository);
  const [left, setLeft] = useState<ReadonlySet<string>>(new Set());
  const { busy, wait } = useWait();
  const name = address.trim().replace(/^https?:\/\//, "").replace(/\/$/, "");
  const coming = OLD_BOARDS.length - left.size;

  if (done) {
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
                {broughtBack > 0
                  ? `Backed up just now · ${broughtBack} ${broughtBack === 1 ? "board" : "boards"} brought back`
                  : "Backed up just now"}
              </Status>
            }
          />
        </SettingsGroup>
      </Frame>
    );
  }
  if (at === "found") {
    return (
      <Frame
        id="backup"
        title="This repository has boards in it"
        line="They aren't on this computer. Bring them back and carry on where you left off, or leave them where they are."
        skippable={false}
        back={() => setAt("key")}
        primary={{
          label: coming === 0 ? "Leave them there" : `Bring back ${coming} ${coming === 1 ? "board" : "boards"}`,
          busy,
          onClick: () => wait(() => settle("backup", { repository: name, broughtBack: coming })),
        }}
      >
        <SettingsGroup>
          {OLD_BOARDS.map(({ name: board, line }) => (
            <SettingsRow
              key={board}
              title={board}
              description={line}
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
          onClick: () =>
            wait(() => (facts.oldBoards ? setAt("found") : settle("backup", { repository: name, broughtBack: 0 }))),
        }}
      >
        <ol className="space-y-4">
          <Instruction number={1} title="Copy the key">
            <CommandSnippet command={KEY} />
          </Instruction>
          <Instruction number={2} title="Add it to the repository, with “Allow write access” ticked">
            <Button size="sm" variant="outline" className="self-start">
              Add a deploy key on GitHub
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
        <span className="text-xs font-normal text-muted-foreground">
          Had a board before? Use the repository it was backed up to, and bring it back.
        </span>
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

export const STEPS: Record<StepId, { name: string; without: string; Step: () => ReactNode }> = {
  agents: { name: "Agents", without: "Your agents can't see the board yet.", Step: AgentsStep },
  github: { name: "GitHub", without: "Sail can't open or review pull requests yet.", Step: GithubStep },
  project: { name: "Project", without: "Sail has no code to work on yet.", Step: ProjectStep },
  sail: { name: "Sail", without: "Sail won't start anything by itself yet.", Step: SailStep },
  backup: { name: "Backup", without: "Your boards are only on this computer.", Step: BackupStep },
};


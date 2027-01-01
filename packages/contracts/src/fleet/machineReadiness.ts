import { AGENT_HARNESSES, type AgentHarness } from "../providers/agentSessions.ts";
import type { RunnerChoice } from "../sail/sail.ts";
import {
  fixPlan,
  installFix,
  installFixId,
  SETUP_GIT_COMMAND,
  T3_LINKS_FIX,
  type InstallTool,
  type MachineFixId,
} from "./machineFixes.ts";
import type {
  Machine,
  MachineCheckState,
  MachineFix,
  MachineLogin,
  MachinePush,
  MachineReadinessGroup,
  MachineReadinessItem,
} from "./fleet.ts";
import { MACHINE_PUSH_CHECKING, t3Trouble } from "./fleet.ts";
import type { ModelChoice } from "../providers/modelProfiles.ts";
import { MODEL_TIERS } from "../providers/modelTiers.ts";
import {
  mcpServersIn,
  OPERATIONS,
  resolveOperationChoice,
  resolveOperationModel,
  type OperationContext,
  type OperationId,
  type UserMcp,
} from "../operations.ts";
import type { OperationNeed } from "../requestShapes.ts";
import {
  OFFERED_HARNESSES,
  OFFERED_PROVIDERS,
  PROVIDERS,
  type ProviderId,
  providersOn,
} from "../providers/providers.ts";
import type { AppSettings } from "../schemas.ts";

// What a connected machine is ready for (docs/features/fleet.md#ready-for): which providers are worth
// checking there, the fix command for what is missing, and the card's three groups (headless runs, T3 Code threads,
// CLI sessions) built from what the machine reported. The hand-off menu and the launch
// options read the CLI sessions group to stop offering a session that would fail.

/** What a login's own fix is: the command that logs it in on the machine. */
export const LOGIN_COMMANDS: Partial<Record<MachineLogin["name"], string>> = {
  claude: "claude",
  codex: "codex login",
  gh: "gh auth login",
  git: SETUP_GIT_COMMAND,
};

const LOGIN_TOOLS: Record<MachineLogin["name"], InstallTool> = {
  claude: "claude-code",
  codex: "codex",
  gh: "gh",
  git: "git",
};

// ── Which providers are in use ───────────────────────────────────────────

/** An automation switched on at some scope, as its config there resolves. */
export interface AutomationInUse {
  operation: OperationId;
  /** Its model choice there; null or `inherit` takes the board's setting for the operation, then the task's. */
  choice: ModelChoice | null;
  /** A custom automation's own model, which applies when `choice` inherits or names a custom model since deleted. */
  actionModel?: ModelChoice | null;
  /** What its runs ask beyond the operation's needs (a custom automation's tools). */
  needs?: readonly OperationNeed[];
  /** The provider picked for the user's own MCP servers its tools name, else what the machines' CLIs have of them. */
  mcp?: Pick<OperationContext, "mcpProvider" | "userMcp">;
  /** Where its runs go: `t3` and `auto` may start T3 Code threads. Null for one with no runner choice. */
  runner: RunnerChoice | null;
}

export type ProvidersInUseSettings = Pick<
  AppSettings,
  | "providers"
  | "handoffMenus"
  | "customHandoffs"
  | "operationModels"
  | "modelTiers"
  | "modelProfiles"
  | "headlessReviewEnabled"
>;

/** The providers that have every one of the user's own MCP servers a run names, on some machine. */
const havingServers = (userMcp: UserMcp | undefined) =>
  userMcp && userMcp.servers.length > 0
    ? OFFERED_HARNESSES.filter((id) => mcpServersIn(userMcp.lists[id], userMcp.servers) === "all")
    : [];

/**
 * The providers worth checking on a machine: added and on in Settings → Providers, and used by something that
 * would run there. That is a hand-off the menus show (its own target, or a custom hand-off's), or a run an automation
 * starts (or the board reviewer), resolved as resolveOperationModel would for a task on each tier and each custom
 * model a label picks, since a task's own model is what `inherit` comes down to. T3 Code counts for a T3 hand-off, or
 * an automation whose runner may start a thread. One whose tools name the user's own MCP servers counts every provider
 * that has them on some machine. In the Providers page's order.
 */
export function configuredProviders(
  settings: ProvidersInUseSettings,
  automations: readonly AutomationInUse[],
): ProviderId[] {
  const active = providersOn(settings);
  const used = new Set<ProviderId>();
  for (const id of active) {
    const target = PROVIDERS[id].handoff;
    if (target && settings.handoffMenus[target]) used.add(id);
  }
  for (const handoff of settings.customHandoffs) used.add(handoff.target);

  const runs: AutomationInUse[] = [
    ...automations,
    ...(settings.headlessReviewEnabled ? [{ operation: "boardReviewer" as const, choice: null, runner: null }] : []),
  ];
  // What `inherit` can come down to on a task: no model (the light tier), each tier, each custom model a label picks.
  const tasks = [
    null,
    ...MODEL_TIERS.map((t) => ({ labels: [], suggestedModel: { tier: t.value, reason: null } })),
    ...settings.modelProfiles.flatMap((p) => (p.labels[0] ? [{ labels: [p.labels[0]], suggestedModel: null }] : [])),
  ];
  for (const run of runs) {
    // In the order a run takes them (runContext in the server's runnerOptions.ts).
    const automation = [run.choice, run.actionModel];
    if (run.runner === "t3" || run.runner === "auto") used.add("t3-code");
    // T3 Code only: headless just for a model picked for a CLI (effectiveRunner), which no task changes.
    if (run.runner === "t3" && !resolveOperationChoice(run.operation, { automation }, settings).explicit) {
      continue;
    }
    // Each machine runs one that names the user's own MCP servers on the provider that has them there, so every provider
    // that has them somewhere is in use, not only the first (ADR 0022).
    const mcps = [
      run.mcp,
      ...havingServers(run.mcp?.userMcp).map((provider) => ({ mcpProvider: { provider, where: "" } })),
    ];
    for (const mcp of mcps) {
      for (const task of OPERATIONS[run.operation].taskScoped ? tasks : [null]) {
        const resolved = resolveOperationModel(
          run.operation,
          { task, automation, ...(run.needs ? { needs: run.needs } : {}), ...mcp },
          settings,
        );
        if (resolved.ok) used.add(resolved.provider);
      }
    }
  }
  return active.filter((id) => used.has(id));
}

// ── The card's groups ────────────────────────────────────────────────────

/** One line of a group: what was checked, how it is, and what fixes it. */
export interface ReadinessRow {
  id: string;
  group: MachineReadinessGroup;
  /** `claude`, `git push · aboard (https)`, `tmux`. */
  name: string;
  state: MachineCheckState;
  /** How the state reads beside the name: "Logged in", "Not installed". */
  words: string;
  detail: string | null;
  fix: MachineFix | null;
  /**
   * The fix the board can name for it (docs/features/fleet.md#fixing-from-the-board), whether or not it may
   * run it there (fixOffer says); null for one only the user can do (a login in a browser).
   */
  fixId: MachineFixId | null;
}

/**
 * `ready`: every check passed. `partial`: something to fix, but it still works for some things (one provider's login,
 * one CLI). `unavailable`: it can't do this at all until fixed. `unknown`: not known yet, or the runner can't tell.
 */
export type ReadinessGroupState = "ready" | "partial" | "unavailable" | "unknown";

export interface ReadinessGroupView {
  id: MachineReadinessGroup;
  title: string;
  /** What it unlocks, in a few words. */
  what: string;
  state: ReadinessGroupState;
  rows: ReadinessRow[];
  /** The rows that need the user (missing or failing). */
  missing: ReadinessRow[];
}

export interface MachineReadinessView {
  groups: ReadinessGroupView[];
  /** Providers added and on that nothing on the machine uses, so they aren't checked there. */
  notChecked: ProviderId[];
}

type ReadinessMachine = Pick<
  Machine,
  "name" | "version" | "connection" | "logins" | "pushes" | "t3" | "os" | "readiness"
>;

const GROUP_INFO: Record<MachineReadinessGroup, { title: string; what: string }> = {
  headless: { title: "Headless runs", what: "Sail and automations" },
  t3: { title: "T3 Code threads", what: "New T3 Code thread" },
  cli: { title: "CLI sessions", what: "A CLI session in a terminal" },
};

const bad = (row: ReadinessRow) => row.state === "missing" || row.state === "failing";

const LOGIN_STATES: Record<MachineLogin["state"], [MachineCheckState, string]> = {
  ok: ["ok", "Logged in"],
  "logged-out": ["failing", "Not logged in"],
  missing: ["missing", "Not installed"],
  unknown: ["unknown", "Couldn't check"],
};

const PUSH_STATES: Record<MachinePush["state"], [MachineCheckState, string]> = {
  ok: ["ok", "Can push"],
  failing: ["failing", "Can't push"],
  // Nothing was refused: it is checked once there is a checkout.
  "not-cloned": ["unknown", "Not set up yet"],
  unknown: ["unknown", "Couldn't check"],
};

/** "git push · aboard (https)": the project, and the transport when known. */
export const pushName = (push: Pick<MachinePush, "title" | "transport">): string =>
  `git push · ${push.title}${push.transport && push.transport !== "other" ? ` (${push.transport})` : ""}`;

/** The headless providers whose login a machine reports. Copilot CLI has no login check. */
const HARNESS_LOGINS: Partial<Record<AgentHarness, MachineLogin["name"]>> = { "claude-code": "claude", codex: "codex" };

function headlessRows(machine: ReadinessMachine, inUse: ReadonlySet<ProviderId>): ReadinessRow[] {
  const logins = machine.logins ?? [];
  // Once a project's push was actually tried, those rows stand for git: the machine-wide check passes on any helper.
  const tried = machine.pushes?.some((push) => push.state === "ok" || push.state === "failing");
  const shown = logins.filter((login) => {
    if (login.name === "git") return !tried;
    if (login.name === "gh") return true;
    return OFFERED_HARNESSES.some((h) => HARNESS_LOGINS[h] === login.name && inUse.has(h));
  });
  const rows: ReadinessRow[] = shown.map((login) => {
    const [state, words] = LOGIN_STATES[login.state];
    const fix =
      login.state === "missing"
        ? installFix(LOGIN_TOOLS[login.name], machine.os)
        : login.state === "logged-out" && LOGIN_COMMANDS[login.name]
          ? { command: LOGIN_COMMANDS[login.name]!, where: "machine" as const }
          : null;
    // Only git's login is a command the board can run; the others open a browser.
    const fixId =
      login.state === "missing"
        ? installFixId(LOGIN_TOOLS[login.name])
        : login.state === "logged-out" && login.name === "git"
          ? ("gh-setup-git" as const)
          : null;
    return {
      id: `login:${login.name}`,
      group: "headless",
      name: login.name === "git" ? "git push" : login.name,
      state,
      words,
      detail: login.detail,
      fix,
      fixId,
    };
  });
  for (const push of machine.pushes ?? []) {
    const [state, words] = PUSH_STATES[push.state];
    rows.push({
      id: `push:${push.projectId}`,
      group: "headless",
      name: pushName(push),
      state,
      words: push.state === "unknown" && push.detail === MACHINE_PUSH_CHECKING ? "Checking" : words,
      detail: push.detail,
      fix: push.state === "failing" && push.command ? { command: push.command, where: "machine" } : null,
      fixId: push.state === "failing" && push.command === SETUP_GIT_COMMAND ? "gh-setup-git" : null,
    });
  }
  return rows;
}

function headlessState(rows: readonly ReadinessRow[], inUse: ReadonlySet<ProviderId>): ReadinessGroupState {
  // Every row unknown, or none at all: nothing to go by.
  if (rows.every((r) => r.state === "unknown")) return "unknown";
  if (!rows.some(bad)) return "ready";
  // No provider in use can log in: nothing can run there at all.
  const providerRows = rows.filter((r) =>
    OFFERED_HARNESSES.some((h) => inUse.has(h) && r.id === `login:${HARNESS_LOGINS[h]}`),
  );
  return providerRows.length > 0 && providerRows.every(bad) ? "unavailable" : "partial";
}

function t3Row(machine: ReadinessMachine): ReadinessRow {
  const base = { id: "t3", group: "t3" as const, name: "T3 Code", fix: null, fixId: null };
  const t3 = machine.t3;
  if (!t3) {
    return {
      ...base,
      state: "unknown",
      words: "Couldn't check",
      detail: machine.connection === "connected" ? olderRunner(machine) : null,
    };
  }
  switch (t3.state) {
    case "connected":
      return { ...base, state: "ok", words: "Connected", detail: null };
    case "read-only":
      return {
        ...base,
        state: "failing",
        words: "Read-only",
        detail: "Its connection can't start threads. Connect it again with a link that allows operating.",
      };
    case "not-connected":
      return { ...base, state: "missing", words: "Not connected", detail: "Connect it under T3 Code on the machine." };
    case "not-running": {
      const trouble = t3Trouble(t3);
      return trouble
        ? { ...base, state: "failing", words: trouble.label, detail: `It is running, but ${trouble.says}.` }
        : { ...base, state: "missing", words: "Not running", detail: t3.detail };
    }
    case "error":
      return { ...base, state: "failing", words: "Refused", detail: t3.detail };
  }
}

/**
 * The runner's item for T3 Code's Antigravity skill links (docs/features/agent-sessions.md#antigravity-in-t3-code):
 * reported only where T3 Code has an Antigravity profile, `failing` while a stray file blocks a link.
 */
export const T3_LINKS_ITEM = "t3:antigravity-links";

const T3_LINKS_WORDS: Record<MachineCheckState, string> = {
  ok: "Linked",
  failing: "Broken",
  missing: "Broken",
  unknown: "Couldn't check",
};

/** The T3 link row, or null where the runner doesn't report one (no Antigravity profile, or an older runner). */
function t3LinksRow(machine: ReadinessMachine): ReadinessRow | null {
  const item = machine.readiness?.find((i) => i.id === T3_LINKS_ITEM);
  if (!item) return null;
  const broken = item.state === "failing" || item.state === "missing";
  return {
    id: T3_LINKS_ITEM,
    group: "t3",
    name: "Antigravity skill links",
    state: item.state,
    words: T3_LINKS_WORDS[item.state],
    detail: item.detail,
    fix: null,
    fixId: broken ? T3_LINKS_FIX : null,
  };
}

const olderRunner = (machine: ReadinessMachine) =>
  `${machine.name}'s runner${machine.version ? ` (${machine.version})` : ""} doesn't report this. Update it to check.`;

function cliRows(machine: ReadinessMachine, inUse: ReadonlySet<ProviderId>): ReadinessRow[] {
  const items = new Map((machine.readiness ?? []).map((item) => [item.id, item]));
  const fromRunner = (id: string, name: string, tool: InstallTool): ReadinessRow => {
    const item: MachineReadinessItem | undefined = items.get(id);
    if (!item) {
      return {
        id,
        group: "cli",
        name,
        state: "unknown",
        words: "Couldn't check",
        detail: machine.readiness === null && machine.connection === "connected" ? olderRunner(machine) : null,
        fix: null,
        fixId: null,
      };
    }
    const words =
      item.state === "ok"
        ? "Installed"
        : item.state === "missing"
          ? "Not installed"
          : item.state === "failing"
            ? "Not usable"
            : "Couldn't check";
    return {
      id,
      group: "cli",
      name,
      state: item.state,
      words,
      detail: item.detail,
      fix: item.fix,
      fixId: item.state === "missing" ? installFixId(tool) : null,
    };
  };
  return [
    fromRunner("tmux", "tmux", "tmux"),
    ...OFFERED_HARNESSES.filter((h) => inUse.has(h)).map((h) => fromRunner(`cli:${h}`, AGENT_HARNESSES[h].cli, h)),
  ];
}

/** tmux: without it, no CLI session opens there at all. */
const BLOCKS_ALL_CLIS = new Set(["tmux"]);

function cliState(rows: readonly ReadinessRow[]): ReadinessGroupState {
  if (rows.some((r) => BLOCKS_ALL_CLIS.has(r.id) && bad(r))) return "unavailable";
  const clis = rows.filter((r) => r.id.startsWith("cli:"));
  if (clis.length > 0 && clis.every(bad)) return "unavailable";
  if (rows.some(bad)) return "partial";
  return rows.every((r) => r.state === "ok") ? "ready" : "unknown";
}

/** Every provider, when the server didn't say which are in use. */
const ALL_PROVIDERS: readonly ProviderId[] = Object.keys(PROVIDERS) as ProviderId[];

/**
 * The card's groups for a machine, from what it last reported. Only the providers in use are
 * listed (all when `providersInUse` is unknown); T3 Code's group only when it is one of them.
 */
export function machineReadiness(
  machine: ReadinessMachine,
  providersInUse: readonly ProviderId[] | undefined,
  activeProviders: readonly ProviderId[] = [],
): MachineReadinessView {
  const inUse = new Set(providersInUse ?? ALL_PROVIDERS);
  const group = (id: MachineReadinessGroup, rows: ReadinessRow[], state: ReadinessGroupState): ReadinessGroupView => ({
    id,
    ...GROUP_INFO[id],
    state,
    rows,
    missing: rows.filter(bad),
  });
  const headless = headlessRows(machine, inUse);
  const cli = cliRows(machine, inUse);
  const groups = [group("headless", headless, headlessState(headless, inUse))];
  if (inUse.has("t3-code")) {
    const t3 = t3Row(machine);
    const links = t3LinksRow(machine);
    // Broken links keep the board's skills from Antigravity threads there; other threads still start.
    const state = bad(t3) ? "unavailable" : t3.state !== "ok" ? "unknown" : links && bad(links) ? "partial" : "ready";
    groups.push(group("t3", links ? [t3, links] : [t3], state));
  }
  groups.push(group("cli", cli, cliState(cli)));
  return { groups, notChecked: activeProviders.filter((id) => !inUse.has(id)) };
}

/**
 * Whether every provider in use is known not to start an agent on the machine: its login is out or its CLI missing, or
 * T3 Code can't start threads there. What the machine hasn't reported counts as working, so only what is known stops a
 * task. Unlike the headless group's state, which is about the logins alone.
 */
export function noProviderWorks(
  machine: Pick<Machine, "logins" | "readiness" | "t3">,
  providersInUse: readonly ProviderId[] = OFFERED_PROVIDERS,
): boolean {
  return providersInUse.every((id) => {
    if (id === "t3-code") return machine.t3 != null && machine.t3.state !== "connected";
    const loginName = HARNESS_LOGINS[id];
    const login = machine.logins?.find((l) => l.name === loginName)?.state;
    if (loginName) return login === "logged-out" || login === "missing";
    return machine.readiness?.find((item) => item.id === `cli:${id}`)?.state === "missing";
  });
}

// ── Before a session is offered ──────────────────────────────────────────

/**
 * Whether a CLI session of `harness` can open on the machine: `unavailable` with the reason when a check says it
 * can't, `unknown` when nothing is known for sure (an older runner, a machine not connected now, a check not made
 * yet). Only `unavailable` turns a session off: the launch's own check still runs for everything else.
 */
export type SessionAvailability =
  | { state: "available"; reason: null }
  | { state: "unknown"; reason: null }
  | { state: "unavailable"; reason: string };

type SessionMachine = Pick<Machine, "name" | "connection"> & Partial<Pick<Machine, "readiness" | "platform">>;

/**
 * Why no CLI session at all can open on the machine (no tmux), or null when nothing known stops them. The machine
 * starts a session by itself in tmux and the user attaches there (docs/features/agent-sessions.md#started-by-a-cloud-board).
 * What isn't known for sure (a machine not connected now) stops nothing.
 */
export function cliSessionsBlocked(machine: SessionMachine): string | null {
  if (machine.connection !== "connected") return null;
  if (machine.platform === "win32") return `tmux, which a session runs in, isn't on ${machine.name} (Windows)`;
  if (machine.readiness?.find((item) => item.id === "tmux")?.state === "missing") {
    return `tmux isn't installed on ${machine.name}`;
  }
  return null;
}

export function cliSessionAvailability(machine: SessionMachine, harness: AgentHarness): SessionAvailability {
  const unknown = { state: "unknown", reason: null } as const;
  if (machine.connection !== "connected") return unknown;
  const blocked = cliSessionsBlocked(machine);
  if (blocked) return { state: "unavailable", reason: blocked };
  const items = new Map((machine.readiness ?? []).map((item) => [item.id, item]));
  const cli = items.get(`cli:${harness}`);
  if (cli?.state === "missing") {
    return { state: "unavailable", reason: `${AGENT_HARNESSES[harness].cli} isn't installed on ${machine.name}` };
  }
  const known = items.get("tmux")?.state === "ok" && cli?.state === "ok";
  return known ? { state: "available", reason: null } : unknown;
}

// ── Fixing from the board ────────────────────────────────────────────────

/** What the card offers on a row that needs the user (docs/features/fleet.md#fixing-from-the-board). */
export interface FixOffer {
  /** Fix: the allow-listed command the board can have the machine run; null when it can't. */
  command: string | null;
  /** Fix with agent: Claude Code on the machine tries it without sudo. */
  agent: boolean;
  /** Why Fix with agent isn't offered where it would help; null when it is, or isn't needed. */
  agentOff: string | null;
  /** Repair: the runner's own fix, which runs no command (T3_LINKS_FIX). Fix with agent is never offered for it. */
  repair?: true;
}

const NO_OFFER: FixOffer = { command: null, agent: false, agentOff: null };

type FixMachine = Pick<Machine, "name" | "connection" | "logins" | "os" | "fixes">;

const loginOk = (machine: FixMachine, name: MachineLogin["name"]) =>
  machine.logins?.find((l) => l.name === name)?.state === "ok";

/**
 * What the board offers to fix `row` with. Fix where the command is allow-listed for the machine's OS (no sudo, no
 * browser); Fix with agent only where Fix can't do it (it would need sudo, the package manager isn't known, or Fix
 * failed: `fixFailed`), with Claude Code logged in there and sudo known to ask for a password, or not be there at all.
 * The T3 link repair is offered wherever its row is broken: it runs no command.
 */
export function fixOffer(machine: FixMachine, row: ReadinessRow, fixFailed = false): FixOffer {
  if (!row.fixId || !machine.fixes || machine.connection !== "connected" || !bad(row)) return NO_OFFER;
  // gh's own login opens a browser: until it is in, setting git up on it does nothing.
  if (row.fixId === "gh-setup-git" && !loginOk(machine, "gh")) return NO_OFFER;
  const plan = fixPlan(row.fixId, machine.os);
  if (plan.kind === "repair") return { ...NO_OFFER, repair: true };
  const command = plan.kind === "run" ? plan.command : null;
  const wanted = plan.kind === "run" ? fixFailed : plan.reason !== "windows";
  if (!wanted) return { command, agent: false, agentOff: null };
  const off = (agentOff: string): FixOffer => ({ command, agent: false, agentOff });
  if (!loginOk(machine, "claude")) return off(`Claude Code isn't logged in on ${machine.name}`);
  if (machine.fixes.sudo === "passwordless") {
    return off(`${machine.name} can become root without a password, so an agent there could run anything as root`);
  }
  if (machine.fixes.sudo === null)
    return off(`${machine.name} couldn't tell whether becoming root asks for a password`);
  return { command, agent: true, agentOff: null };
}

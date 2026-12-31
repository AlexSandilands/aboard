// Settings › Providers: how each provider stands on each machine, as one verdict, from what the machine last said of its
// CLIs and logins (`GET /api/fleet/providers`, `GET /api/fleet`) and its board access (`GET /api/fleet/board-access`).
import {
  LOGIN_COMMANDS,
  type Machine,
  type MachineBoardAccess,
  type MachineLogin,
  type MachineProviders,
  type MachineSkillSync,
  OFFERED_PROVIDERS,
  type ProviderBoardAccess,
  type ProviderId,
  type ProviderSetting,
  PROVIDERS,
  remindsOf,
} from "@repo/contracts";
import { asSentence, type BadgeTone, t3Line } from "../fleet/fleet.logic";
import { versionOf } from "../providers.logic";
import type { StatusTone } from "../shell/settingsLayout";
import { isOffline, type MachineRow } from "./machineRows.logic";

export interface Line {
  tone: StatusTone;
  text: string;
}

/** A provider on one machine. */
export interface Standing {
  machine: Machine;
  tone: StatusTone;
  /** The verdict in a few words: "Signed in", "Not installed". */
  line: string;
  version: string | null;
  /** Work can run on it there now. */
  ready: boolean;
  /** What to know about it: why its command doesn't run, or what T3 Code said. */
  note: string | null;
  /** The command that signs it in there, when it is signed out. */
  signIn: string | null;
  /** Why its command can't be set, or its T3 Code connected, from here now; null when it can. */
  blocked: string | null;
  cliPath: string;
  /** The board's MCP server in it there; null while that isn't known, and for T3 Code. */
  access: ProviderBoardAccess | null;
}

/** What a connected machine's row says until it has answered. */
const CHECKING = "Checking…";

const LOGINS: Partial<Record<ProviderId, MachineLogin["name"]>> = { "claude-code": "claude", codex: "codex" };

const T3_TONES: Record<BadgeTone, StatusTone> = {
  success: "success",
  warning: "warning",
  info: "muted",
  error: "danger",
};

/** How the machine itself stands, when that is what decides: null for one that can be asked. */
function away(machine: Machine): Pick<Standing, "tone" | "line" | "blocked"> | null {
  const { name } = machine;
  switch (machine.connection) {
    case "connected":
      return null;
    case "needs-update":
      return { tone: "warning", line: "Needs an update", blocked: `${name} needs an update first` };
    case "connecting":
      return { tone: "muted", line: "Connecting…", blocked: `${name} isn't connected yet` };
    default:
      return { tone: "muted", line: "Offline", blocked: `${name} isn't connected` };
  }
}

function t3Standing(base: Standing): Standing {
  const { machine } = base;
  const { badge, text, connect } = t3Line(machine);
  const state = machine.t3?.state;
  // Its sentence only where the state alone doesn't say what to do: the row's info has how to pair.
  const note = !connect ? text : machine.t3?.detail && state !== "connected" ? asSentence(machine.t3.detail) : null;
  return {
    ...base,
    tone: badge ? T3_TONES[badge.tone] : "muted",
    line: badge?.label ?? "Not known yet",
    ready: state === "connected",
    note,
    blocked: connect ? null : text,
  };
}

/** How provider `id` stands on `machine`. */
export function standing(
  id: ProviderId,
  machine: Machine,
  report: MachineProviders | undefined,
  access: MachineBoardAccess | undefined,
): Standing {
  const base: Standing = {
    machine,
    tone: "muted",
    line: CHECKING,
    version: null,
    ready: false,
    note: null,
    signIn: null,
    blocked: null,
    cliPath: report?.cliPaths[id] ?? "",
    access: access?.providers.find((p) => p.provider === id) ?? null,
  };
  const gone = away(machine);
  if (id === "t3-code") return gone ? { ...base, ...gone } : t3Standing(base);
  const part = report?.report.providers;
  const cli = part?.ok ? part.value.providers.find((p) => p.id === id)?.cli : undefined;
  const version = cli?.found && cli.version ? versionOf(cli.version) : null;
  if (gone) return { ...base, ...gone, version };
  if (part && !part.ok) return { ...base, tone: "warning", line: "Couldn't check", note: asSentence(part.error) };
  if (!cli) return report?.state === "unanswered" ? { ...base, tone: "warning", line: "Didn't answer" } : base;
  if (!cli.found) {
    // Nothing on PATH is a provider the machine doesn't have; a path set by hand, or a command that fails, is a fault.
    if (cli.path === null && !base.cliPath) return { ...base, line: "Not installed" };
    const line = cli.path === null ? "Not found there" : "Not working";
    return { ...base, tone: "warning", line, note: cli.error && asSentence(cli.error) };
  }
  const login = machine.logins?.find((l) => l.name === LOGINS[id]);
  if (login?.state === "logged-out") {
    return { ...base, tone: "warning", line: "Not signed in", version, signIn: LOGIN_COMMANDS[login.name] ?? null };
  }
  return { ...base, tone: "success", line: login?.state === "ok" ? "Signed in" : "Installed", version, ready: true };
}

/** A switched-on provider in one line, over its machines: its version on the only one, else how many it is ready on. */
export function summary(list: readonly Standing[]): Line {
  const [first] = list;
  if (!first) return { tone: "muted", text: "No machine yet" };
  if (list.length === 1) return { tone: first.tone, text: (first.ready && first.version) || first.line };
  if (list.every((s) => s.line === CHECKING)) return { tone: "muted", text: CHECKING };
  const ready = list.filter((s) => s.ready).length;
  return {
    tone: ready === list.length ? "success" : ready > 0 ? "warning" : "muted",
    text: `Ready on ${ready} of ${list.length} machines`,
  };
}

/** Whether lacking board access is what to say of it: with more wrong, what isn't silenced comes first. */
const lacksAccess = (s: Standing): boolean =>
  s.access !== null && (remindsOf(s.access) ?? s.access.attention[0]) === "board";

/** What lights Settings' dots (`providerTrouble`), so the page warns of the same. */
const wantsUser = (s: Standing): boolean => s.access !== null && remindsOf(s.access) !== null;

/** A provider's machine as its lists show it. */
export interface StandingRow extends MachineRow {
  standing: Standing;
  /** The board's skills in it there, where Board access says how they are; else null. */
  skills: Line | null;
}

/** A machine as the search and filters see it: attention is for every warning its rows show, its skills' too. */
export const standingRow = (s: Standing, skills: Line | null): StandingRow => ({
  standing: s,
  skills,
  name: s.machine.name,
  note: s.machine.note,
  attention:
    skills?.tone === "warning" ||
    wantsUser(s) ||
    // A warning that isn't the user's to silence, such as a machine that needs an update.
    (!s.access?.attention.length && (s.tone === "warning" || s.tone === "danger")),
  offline: isOffline(s.machine),
});

/**
 * The line of a provider in the list: its board access where something is left to do about it, else its summary. An agent
 * app warns only of what the server says needs the user, as Settings' dots do: never of a machine that is away.
 */
export function listLine(list: readonly Standing[]): Line {
  const missing = list.filter(lacksAccess).length;
  const line = missing === 0 ? summary(list) : null;
  const warns = list.some(wantsUser);
  if (line) {
    if (list.every((s) => s.access === null)) return line;
    return { ...line, tone: warns ? "warning" : line.tone === "success" ? "success" : "muted" };
  }
  return {
    tone: warns ? "warning" : "muted",
    text: list.length === 1 ? "Not connected to the board" : `No board access on ${missing} of ${list.length}`,
  };
}

/**
 * The line under the picked provider's name: the list's. On the only machine what is right is said in full, "Signed in",
 * where the list has room for the version alone.
 */
export function headingLine(list: readonly Standing[]): Line {
  const line = listLine(list);
  const [first] = list;
  return list.length === 1 && first && line.tone === "success" ? { tone: first.tone, text: first.line } : line;
}

/** What a switched-off provider's line says: "Not installed" only once every machine has said so. */
export const offLine = (list: readonly Standing[]): string =>
  list.length > 0 && list.every((s) => s.line === "Not installed") ? "Not installed" : "Off";

/** The board's MCP server in a provider on a machine. */
export function accessLine(access: Pick<ProviderBoardAccess, "state">): Line {
  switch (access.state) {
    case "connected":
      return { tone: "success", text: "Connected" };
    case "connecting":
      return { tone: "muted", text: "Connecting…" };
    case "failed":
      return { tone: "danger", text: "Couldn't connect" };
    default:
      return { tone: "warning", text: "Not connected" };
  }
}

/** The board's skills in a provider on a machine, as its last sync left them. */
export function skillsLine(id: ProviderId, sync: MachineSkillSync | undefined): Line {
  if (sync?.state === "syncing") return { tone: "muted", text: "Updating…" };
  if (sync?.state === "failed") return { tone: "warning", text: "Couldn't update the skills" };
  const there = sync?.harnesses.find((h) => h.harness === PROVIDERS[id].skill);
  if (!there) return { tone: "muted", text: "No skills yet" };
  const count = there.installed.length + there.differs.length;
  const skills = `${count} ${count === 1 ? "skill" : "skills"}`;
  return there.differs.length > 0
    ? { tone: "warning", text: `${skills}, ${there.differs.length} changed there` }
    : { tone: "success", text: `${skills}, up to date` };
}

/** The same where Board access has a row for the machine: one that has the provider's CLI. */
export const boardSkills = (id: ProviderId, s: Standing, sync: MachineSkillSync | undefined): Line | null =>
  s.access === null || s.access.state === "absent" ? null : skillsLine(id, sync);

/** The provider shown at first: the one a link or a search names, else the first switched on, else the first offered. */
export function firstProvider(
  requested: ProviderId | null,
  settings: readonly Pick<ProviderSetting, "id" | "enabled">[],
): ProviderId {
  if (requested && PROVIDERS[requested].offered) return requested;
  return OFFERED_PROVIDERS.find((id) => settings.some((p) => p.id === id && p.enabled)) ?? OFFERED_PROVIDERS[0]!;
}

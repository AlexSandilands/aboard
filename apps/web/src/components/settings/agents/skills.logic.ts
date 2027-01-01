import {
  BRAND,
  customAutomationKey,
  numberedSkillName,
  planSkillName,
  ReviewSkillRef,
  reviewSkillName,
  SAIL_REVIEW_PRS,
  SKILL_HARNESS_LABELS,
  SKILL_NAME_MAX,
  type AppSettings,
  type BoardSkill,
  type CustomAutomation,
  type Machine,
  type MachineSkillSync,
  type Project,
  type SailScopeEntry,
  type SkillSource,
  type SkillSyncHarness,
} from "@repo/contracts";
import type { StatusTone } from "../shell/settingsLayout";
import { isOffline, type MachineRow } from "./machineRows.logic";
import type { SettingsTarget } from "~/components/settings/shell/settingsIndex.logic";

// Settings › Skills (docs/features/mcp.md#the-boards-skills): the board's skills in groups, where each is used, and how
// each machine stands with it.

const GROUP_LABELS: Record<SkillSource, string> = {
  builtin: "Built in",
  user: "Yours",
  automation: "From automations",
};

/** The library in its groups, built-ins first, leaving out a group with nothing in it. */
export function skillGroups(
  skills: readonly BoardSkill[],
): Array<{ source: SkillSource; label: string; skills: BoardSkill[] }> {
  return (["builtin", "user", "automation"] as const)
    .map((source) => ({ source, label: GROUP_LABELS[source], skills: skills.filter((s) => s.source === source) }))
    .filter((group) => group.skills.length > 0);
}

/** The skill picked, else the first: a deleted one falls back rather than leaving the detail empty. */
export function pickedSkill(skills: readonly BoardSkill[], picked: string | null): BoardSkill | null {
  return skills.find((s) => s.name === picked) ?? skills[0] ?? null;
}

/** A skill's row id, a settings target (`agents.skills.skill-<name>`). */
export const skillRowId = (name: string) => `agents.skills.skill-${name}` as const;

/** The skill a settings target names, if it names one. */
export function skillOfTarget(target: string): string | null {
  const prefix = "agents.skills.skill-";
  return target.startsWith(prefix) ? target.slice(prefix.length) : null;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The machines whose copy of the skill was changed there by hand. */
export const changedOn = (skill: Pick<BoardSkill, "name">, syncs: readonly MachineSkillSync[]): MachineSkillSync[] =>
  syncs.filter((sync) => changedIn(skill, sync).length > 0);

/** What the list says of them: their names, or how many there are when those wouldn't fit. */
export const changedOnText = (changed: readonly Pick<MachineSkillSync, "machineName">[]): string =>
  `Changed on ${changed.length > 2 ? `${changed.length} machines` : changed.map((sync) => sync.machineName).join(", ")}`;

/** The agent apps on a machine whose copy of the skill was changed there by hand. */
export const changedIn = (skill: Pick<BoardSkill, "name">, sync: MachineSkillSync): SkillSyncHarness[] =>
  sync.harnesses.flatMap((h) => (h.differs.includes(skill.name) ? [h.harness] : []));

/** The versions a machine offers to keep: one per agent app whose copy was changed, named when there are several. */
export function keepChoices(
  skill: Pick<BoardSkill, "name">,
  sync: MachineSkillSync,
): Array<{ harness: SkillSyncHarness; label: string }> {
  const changed = changedIn(skill, sync);
  return changed.map((harness) => ({
    harness,
    label: changed.length > 1 ? `Keep ${SKILL_HARNESS_LABELS[harness]}'s` : "Keep that version",
  }));
}

/** How a machine stands with one skill; `changed` when its copy waits for the user to choose. */
export function machineSkillLine(
  skill: Pick<BoardSkill, "name" | "on">,
  sync: MachineSkillSync,
  connected: boolean,
): { tone: StatusTone; label: string; changed?: true } {
  if (sync.state === "unsupported") return { tone: "muted", label: "Needs an update before it takes skills" };
  if (sync.state === "syncing") return { tone: "muted", label: "Syncing…" };
  if (sync.state === "failed") return { tone: "danger", label: sync.error ?? "The last sync failed" };
  if (sync.state === "never") return { tone: "muted", label: connected ? "Not synced yet" : "Syncs when it connects" };
  if (!skill.on) return { tone: "muted", label: "Off" };
  const changed = changedIn(skill, sync);
  if (changed.length > 0) {
    // Which app's, where the machine has the skill in more than one.
    const label =
      sync.harnesses.length > 1
        ? `Changed in ${changed.map((h) => SKILL_HARNESS_LABELS[h]).join(" and ")}`
        : "Changed there by hand";
    return { tone: "warning", label, changed: true };
  }
  if (sync.harnesses.some((h) => h.installed.includes(skill.name))) return { tone: "success", label: "Up to date" };
  return {
    tone: "muted",
    label: sync.harnesses.length === 0 ? "No provider that is on takes skills" : "Gets it at the next sync",
  };
}

/**
 * Whether the skill's page lists the machines: with several there is one to tell from another, and with one there is
 * only something to say when it isn't simply up to date.
 */
export const showsMachines = (skill: Pick<BoardSkill, "name">, syncs: readonly MachineSkillSync[]): boolean =>
  syncs.length > 1 ||
  changedOn(skill, syncs).length > 0 ||
  syncs.some((sync) => sync.state === "failed" || sync.state === "unsupported");

/** A machine as the search and filters see it. */
export function skillRow(
  skill: Pick<BoardSkill, "name" | "on">,
  sync: MachineSkillSync,
  connection: Machine["connection"],
): MachineRow & { sync: MachineSkillSync } {
  const { tone } = machineSkillLine(skill, sync, connection === "connected");
  const attention = tone === "warning" || tone === "danger" || sync.state === "unsupported";
  return { sync, name: sync.machineName, attention, offline: isOffline({ connection }) };
}

/** The name a copy of the skill starts with: `my-` and the skill's, numbered when that is taken. */
export function duplicateName(name: string, skills: readonly Pick<BoardSkill, "name">[]): string {
  const base = `my-${name.replace(new RegExp(`^(?:my-|${BRAND.id}-)`), "")}`.slice(0, SKILL_NAME_MAX);
  let copy = base;
  for (let n = 2; skills.some((s) => same(s.name, copy)); n++) copy = numberedSkillName(base, n);
  return copy;
}

/** Something that uses a skill, and the setting that says so. */
export interface SkillUse {
  label: string;
  to: SettingsTarget;
  /** The project it is a setting of. */
  project?: string;
}

/** Where a skill is used: the board's choices, each project's own, and the automations that name it. */
export function usedBy(
  name: string,
  from: {
    settings: Pick<AppSettings, "reviewSkill" | "planSkill"> | undefined;
    projects: readonly Pick<Project, "id" | "title" | "reviewSkill" | "planSkill">[];
    /** Sail's automations for every project, with what each runs with. */
    scope: readonly Pick<SailScopeEntry, "automation" | "effectiveConfig">[];
    titleOf: (automation: string) => string;
    custom: readonly Pick<CustomAutomation, "id" | "name" | "action">[];
  },
): SkillUse[] {
  const uses: SkillUse[] = [];
  const { settings, projects, scope, titleOf, custom } = from;
  if (settings && same(reviewSkillName(settings.reviewSkill), name)) {
    uses.push({ label: "Tasks › Review skill", to: "tasks.review.skill" });
  }
  if (settings && same(planSkillName(settings.planSkill), name)) {
    uses.push({ label: "Tasks › Planning skill", to: "tasks.planning.skill" });
  }
  for (const project of projects) {
    const own = [
      project.reviewSkill && reviewSkillName(project.reviewSkill),
      project.planSkill && planSkillName(project.planSkill),
    ];
    if (own.some((skill) => skill && same(skill, name)))
      uses.push({ label: project.title, to: "project.overrides", project: project.id });
  }
  if (same(name, `${BRAND.id}-automations`)) {
    uses.push({ label: "Agents writing a Sail automation", to: "sail.automations" });
  }
  for (const { automation, effectiveConfig } of scope) {
    const skill = ReviewSkillRef.safeParse(effectiveConfig.skill);
    if (!skill.success) continue;
    // Built in means the review skill for the one that reviews; the others' is part of their prompt.
    const used =
      skill.data.source === "builtin" ? automation === SAIL_REVIEW_PRS && reviewSkillName(skill.data) : skill.data.name;
    if (used && same(used, name)) uses.push({ label: titleOf(automation), to: `sail.automations.${automation}` });
  }
  for (const { id, name: title, action } of custom) {
    if (action.kind === "agent" && same(action.skill, name)) {
      uses.push({ label: title, to: `sail.automations.${customAutomationKey(id)}` });
    }
  }
  return uses;
}

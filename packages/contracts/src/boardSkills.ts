import { z } from "zod";
import { AUTOMATIONS_SKILL_DESCRIPTION, BOARD_SKILL_DESCRIPTION, SHIPPED_SKILLS } from "./boardSkill.ts";
import { BRAND } from "./brand.ts";
import { BUILTIN_PLAN_SKILL_BODY } from "./planPrompt.ts";
import { PROVIDERS, ProviderId, providerActive, type ProviderSetting } from "./providers/providers.ts";
import { BUILTIN_REVIEW_SKILL_BODY } from "./reviews/reviewPrompt.ts";
import {
  ReportedSkill,
  SkillBody,
  SkillFiles,
  SkillName,
  SkillSyncHarnessResult,
  SkillSyncHarness,
} from "./skillSync.ts";

// The skills Cortex holds (docs/features/mcp.md#the-boards-skills): the built-ins, read from here at runtime so an
// update ships their new text, the user's own and those automations brought. Every machine gets each one that is on, with
// the same text.

/** The planning skill's frontmatter description; `skills/aboard-plan/SKILL.md` ships the same text. */
export const BUILTIN_PLAN_SKILL_DESCRIPTION =
  "Plan tasks from the user's task board with them before any code is written. Use when asked to plan one or several tasks, when the board hands you a planning prompt, or when Backlog tasks need plans. Researches each task, prints a draft plan, asks the open questions, then saves it with set_plan, a suggested model tier and labels. Never implements.";

/** The review skill's frontmatter description; `skills/aboard-review/SKILL.md` ships the same text. */
export const BUILTIN_REVIEW_SKILL_DESCRIPTION =
  "Independent code review of a task on the user's task board before its pull request is opened. Use when asked to review a task, when acting as the reviewer subagent in a local review round, or when the board hands you a reviewer brief. Reads the task and the branch diff, records findings with submit_review, never edits files.";

const skillFile = (name: string, description: string, body: string) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}`;

/** A skill that comes with the app: its folder's name, the description its frontmatter has, and its `SKILL.md`. */
export interface BuiltinSkill {
  name: string;
  description: string;
  file: () => string;
}

const SHIPPED_DESCRIPTIONS: Record<(typeof SHIPPED_SKILLS)[number]["key"], string> = {
  board: BOARD_SKILL_DESCRIPTION,
  automations: AUTOMATIONS_SKILL_DESCRIPTION,
};

/** The built-in skills, in the order Settings lists them: the board's two, then planning and review. */
export function builtinSkills(): BuiltinSkill[] {
  return [
    ...SHIPPED_SKILLS.map((s) => ({ name: s.id, description: SHIPPED_DESCRIPTIONS[s.key], file: s.file })),
    {
      name: `${BRAND.id}-plan`,
      description: BUILTIN_PLAN_SKILL_DESCRIPTION,
      file: () => skillFile(`${BRAND.id}-plan`, BUILTIN_PLAN_SKILL_DESCRIPTION, BUILTIN_PLAN_SKILL_BODY),
    },
    {
      name: `${BRAND.id}-review`,
      description: BUILTIN_REVIEW_SKILL_DESCRIPTION,
      file: () => skillFile(`${BRAND.id}-review`, BUILTIN_REVIEW_SKILL_DESCRIPTION, BUILTIN_REVIEW_SKILL_BODY),
    },
  ];
}

/** `name` and `description` from YAML frontmatter; enough for the one-line values skills use. */
export function parseSkillFrontmatter(text: string): { name: string | null; description: string | null } {
  const block = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
  const field = (key: string) => {
    const raw = new RegExp(`^${key}:[ \t]*(.*)$`, "m").exec(block)?.[1]?.trim();
    if (!raw) return null;
    return raw.replace(/^(["'])(.*)\1$/, "$2") || null;
  };
  return { name: field("name"), description: field("description") };
}

/** A SKILL.md's instructions: its text without the frontmatter block, for a prompt that carries the skill. */
export const skillInstructions = (text: string): string => text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();

/**
 * The skill's text with its frontmatter `name:` set to `name` (added, with a frontmatter block, when there is none).
 * Harnesses go by that name before the folder's, so it has to be the one the board keeps it by, whatever the file
 * brought. Only the frontmatter block is edited, never a `name:` line in the body.
 */
export function withFrontmatterName(body: string, name: string): string {
  // The empty block (`---` straight after `---`) is tried first, so it isn't read as running on to a later `---`.
  const block = /^---\r?\n(?:---(?=\r?\n|$)|([\s\S]*?)\r?\n---(?=\r?\n|$))/.exec(body);
  if (!block) return `---\nname: ${name}\n---\n${body}`;
  const inside = block[1] ?? "";
  const nameLine = /^name:[ \t]*.*$/m;
  const fields = nameLine.test(inside)
    ? inside.replace(nameLine, `name: ${name}`)
    : `name: ${name}${inside ? `\n${inside}` : ""}`;
  return body.replace(block[0], () => `---\n${fields}\n---`);
}

/** Where a skill came from: the app, the user (Add skill) or an automation's file. */
export const SkillSource = z.enum(["builtin", "user", "automation"]);
export type SkillSource = z.infer<typeof SkillSource>;

/** One of the board's skills (`GET /api/skill-library`). */
export const BoardSkill = z.object({
  name: SkillName,
  description: z.string().nullable(),
  /** The whole `SKILL.md`. */
  body: z.string(),
  files: SkillFiles,
  source: SkillSource,
  /** The automation it came with; null for the others, and once that automation is gone. */
  automationId: z.string().nullable(),
  /** Null for a built-in, which changes with the app. */
  updatedAt: z.string().nullable(),
  /** Off, it is on no machine: the next sync takes it away. */
  on: z.boolean(),
});
export type BoardSkill = z.infer<typeof BoardSkill>;

/**
 * The instructions of a skill setting's choice, for a prompt that would otherwise name its file, when the board has that
 * skill switched off and so on no machine; null for any other.
 */
export function offSkillText(skill: { source: string; name?: string }, skills: readonly BoardSkill[]): string | null {
  const name = skill.source === "builtin" ? undefined : skill.name?.toLowerCase();
  const held = name && skills.find((s) => s.name.toLowerCase() === name);
  return held && !held.on ? skillInstructions(held.body) : null;
}

/** `POST /api/skill-library` and `PUT /api/skill-library/:name`: a `SKILL.md`, named by its frontmatter unless `name`. */
export const SaveSkillInput = z.object({
  name: SkillName.optional(),
  body: SkillBody,
});
export type SaveSkillInput = z.infer<typeof SaveSkillInput>;

/** `PUT /api/skill-library/:name/switch`: whether machines get the skill. */
export const SwitchSkillInput = z.object({ on: z.boolean() });
export type SwitchSkillInput = z.infer<typeof SwitchSkillInput>;

/**
 * `POST /api/skill-sync/:machineId/sync`: Sync now, and the skills to write over hand-made changes (Use the server's).
 * The built-ins always are.
 */
export const SyncMachineSkillsInput = z.object({ overwrite: z.array(SkillName).default([]) });
export type SyncMachineSkillsInput = z.input<typeof SyncMachineSkillsInput>;

/**
 * `POST /api/skill-sync/:machineId/skills/:name/keep`: Keep that version. `harness` is the agent app whose copy to keep,
 * needed where more than one was changed.
 */
export const KeepMachineSkillInput = z.object({ harness: SkillSyncHarness.optional() });
export type KeepMachineSkillInput = z.infer<typeof KeepMachineSkillInput>;

/**
 * Cortex's view of one machine's skills (`GET /api/skill-sync`): its last sync, which the Fleet card and Settings › Skills show.
 */
export const MachineSkillSync = z.object({
  machineId: z.string(),
  machineName: z.string(),
  /**
   * `unsupported`: a runner from before skill sync, which needs an update. `never`: not synced since the board
   * started. `failed`: the last sync didn't finish (`error`), and the last result stands.
   */
  state: z.enum(["synced", "syncing", "failed", "never", "unsupported"]),
  /** When the last sync finished; null before the first. */
  syncedAt: z.string().nullable(),
  error: z.string().nullable(),
  /** Each agent app's skills as the last sync left them. */
  harnesses: z.array(SkillSyncHarnessResult),
  /** The machine's own skills, as it last said. */
  others: z.array(ReportedSkill),
});
export type MachineSkillSync = z.infer<typeof MachineSkillSync>;

/** The skills that differ in any agent app on the machine, by name: what "2 differ" counts. */
export const skillsThatDiffer = (sync: Pick<MachineSkillSync, "harnesses">): string[] =>
  [...new Set(sync.harnesses.flatMap((h) => h.differs))].sort();

/** The agent apps the board's skills go in on its machines: those of the providers switched on, in the board's order. */
export const skillHarnesses = (settings: { providers: readonly ProviderSetting[] }): SkillSyncHarness[] =>
  ProviderId.options.flatMap((id) => {
    const skill = PROVIDERS[id].skill;
    return skill && providerActive(settings, id) ? [skill] : [];
  });

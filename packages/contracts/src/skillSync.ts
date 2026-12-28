import { z } from "zod";
import { defineMachineOperation } from "./fleet/machineOperations.ts";

// Installing the board's skills on its machines (docs/features/mcp.md#the-boards-skills): Cortex holds the skills
// (boardSkills.ts) and sends each machine the whole list it should have; the machine writes them into its agent apps'
// global skill folders and says what it found there.

/** The harnesses the board can install its skills for, each reading global skills from its own folder. */
export const SkillSyncHarness = z.enum(["claude", "copilot", "codex", "antigravity"]);
export type SkillSyncHarness = z.infer<typeof SkillSyncHarness>;

/** The longest name a skill may have. */
export const SKILL_NAME_MAX = 64;

/** Names Windows keeps for devices: no file or folder can have one, with any extension after it. */
const WINDOWS_DEVICE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** Whether Windows refuses a file or folder of this name (`nul`, `con.md`): skills are written on every machine. */
export const windowsReservedName = (segment: string): boolean => WINDOWS_DEVICE.test(segment.split(".")[0]!.trim());

/** What a name Windows keeps for a device is told. */
export const WINDOWS_RESERVED_MESSAGE = "Windows keeps that name for a device (CON, NUL, COM1…); pick another";

/** A skill's name, which is also its folder's: no path characters. */
export const SkillName = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/, "Use letters, digits, - and _ in a skill's name")
  .max(SKILL_NAME_MAX, `A skill's name has at most ${SKILL_NAME_MAX} characters`)
  .refine((name) => !windowsReservedName(name), WINDOWS_RESERVED_MESSAGE);
export type SkillName = z.infer<typeof SkillName>;

/** `base` with `-n` on the end, cut so the whole stays a name the board can keep (`SKILL_NAME_MAX`). */
export const numberedSkillName = (base: string, n: number): string => {
  const suffix = `-${n}`;
  return `${base.slice(0, SKILL_NAME_MAX - suffix.length)}${suffix}`;
};

/** The most skills one sync sends a machine: the board holds no more than this, built-ins included. */
export const SKILLS_SYNC_MAX = 200;

/** The longest `SKILL.md` the board keeps or installs. */
export const SKILL_BODY_MAX = 100_000;
export const SkillBody = z.string().min(1).max(SKILL_BODY_MAX);

/** The folder's own `SKILL.md`, which a file beside it may not replace. */
const SKILL_FILE = /^skill\.md$/i;

/**
 * Files beside a skill's `SKILL.md`, by their path in its folder (`reference/api.md`): plain segments only, so none
 * can climb out of the folder or replace the skill itself.
 */
export const SkillFiles = z
  .record(
    z
      .string()
      .regex(/^[A-Za-z0-9_][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*)*$/, "Not a path inside the skill's folder")
      .max(200)
      .refine((path) => !SKILL_FILE.test(path), "SKILL.md is the skill's own text")
      .refine((path) => !path.split("/").some(windowsReservedName), WINDOWS_RESERVED_MESSAGE),
    z.string().max(SKILL_BODY_MAX),
  )
  .refine((files) => Object.keys(files).length <= 20, "At most 20 files beside a skill");
export type SkillFiles = z.infer<typeof SkillFiles>;

/** One skill as every machine should have it. */
export const SyncedSkill = z.object({
  name: SkillName,
  /** The whole `SKILL.md`. */
  body: SkillBody,
  files: SkillFiles.default({}),
});
export type SyncedSkill = z.infer<typeof SyncedSkill>;

/**
 * `skills.sync`: the whole list of skills the machine should have from the board, and the agent apps to put them in.
 * The machine writes each one that is missing or still as the board last wrote it, leaves a copy changed there by hand
 * alone unless it is in `overwrite`, and takes away what the board installed before and no longer sends (or put in an
 * app no longer listed), again unless it was changed there.
 */
export const SKILLS_SYNC_OPERATION = defineMachineOperation({
  id: "skills.sync",
  whileUpdating: true,
  scopes: ["machine"],
  args: z.object({
    skills: z.array(SyncedSkill).max(SKILLS_SYNC_MAX),
    harnesses: z.array(SkillSyncHarness),
    /** Skills to write even where the copy there was changed by hand: the built-ins, and Use the server's. */
    overwrite: z.array(SkillName).default([]),
  }),
  timeoutMs: 60_000,
});
export type SkillsSyncArgs = z.input<typeof SKILLS_SYNC_OPERATION.args>;

/** What one agent app has of the board's skills after a sync. */
export const SkillSyncHarnessResult = z.object({
  harness: SkillSyncHarness,
  /** Its global `skills/` folder on the machine. */
  path: z.string(),
  /** Skills there as the board sent them. */
  installed: z.array(z.string()),
  /** Skills the board sent whose copy there was changed by hand: left as they are until overwritten. */
  differs: z.array(z.string()),
  /** Skills the board installed before and no longer sends, taken away now. */
  removed: z.array(z.string()),
  /** Of those, ones changed there by hand, so left in place. */
  kept: z.array(z.string()),
});
export type SkillSyncHarnessResult = z.infer<typeof SkillSyncHarnessResult>;

/** A skill on the machine the board didn't put there: the user's own, which an automation may name. */
export const ReportedSkill = z.object({
  name: z.string(),
  description: z.string().nullable(),
  /** The folder it is in, for display (`~/.claude/skills`). */
  root: z.string(),
});
export type ReportedSkill = z.infer<typeof ReportedSkill>;

export const SkillsSyncResult = z.object({
  harnesses: z.array(SkillSyncHarnessResult),
  /** The machine's own global skills, beside the board's. */
  others: z.array(ReportedSkill),
});
export type SkillsSyncResult = z.infer<typeof SkillsSyncResult>;

/**
 * `skill.read`: one of the machine's own skills, by its name, for an automation shared with it; with `harness`, the copy
 * that agent app has, for Keep that version (a machine from before it was sent reads the first it finds).
 */
export const SKILL_READ_OPERATION = defineMachineOperation({
  id: "skill.read",
  whileUpdating: true,
  scopes: ["machine"],
  args: z.object({ name: SkillName, harness: SkillSyncHarness.optional() }),
  timeoutMs: 15_000,
});

/**
 * The skill's whole `SKILL.md`; null when the machine has none of that name. `harness`: the agent app whose copy it is,
 * when one was asked for (a machine from before that says none).
 */
export const SkillReadResult = z.object({
  skill: z.object({ name: SkillName, body: SkillBody }).nullable(),
  harness: SkillSyncHarness.optional(),
});
export type SkillReadResult = z.infer<typeof SkillReadResult>;

/**
 * The skill a Sail run sent to a machine uses (a custom automation's), as that machine should have it, and the agent
 * apps to put it in: the machine installs it before the agent starts, as a sync would.
 */
export const CarriedSkills = z.object({
  skills: z.array(SyncedSkill).max(20),
  harnesses: z.array(SkillSyncHarness),
});
export type CarriedSkills = z.infer<typeof CarriedSkills>;

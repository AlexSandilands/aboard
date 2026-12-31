import {
  builtinSkills,
  numberedSkillName,
  parseSkillFrontmatter,
  SaveSkillInput,
  SKILL_BODY_MAX,
  SkillName,
  SKILLS_SYNC_MAX,
  skillInstructions,
  SyncedSkill,
  withFrontmatterName,
  type BoardSkill,
  type BundleSkill,
} from "@repo/contracts";
import { AppError } from "../errors.ts";
import type { Core } from "./core.ts";
import { SKILLS_OFF_KEY } from "./sailKeys.ts";

// The skills Cortex holds and installs on every machine (docs/features/mcp.md#the-boards-skills): the built-ins, read
// from the app; the user's own; and those automations' files brought. Every machine gets each one that is on, with the
// same text. Machines are sent the list by the fleet's skill sync
// (fleet/cortex/skillSyncs.ts), which follows `skills.changed`.

/** A skill an automation's file brought, as it was kept: under its own name, or another when that was taken. */
export interface KeptSkill {
  name: string;
  renamed: boolean;
}

export interface SkillsService {
  /** Every skill the board holds: the built-ins first, in the app's order, then the others by name. */
  list(): BoardSkill[];
  /** One by its name, in any case; null when the board has none. */
  find(name: string): BoardSkill | null;
  /** As `find`, throwing NOT_FOUND. */
  get(name: string): BoardSkill;
  /**
   * Adds one of the user's, named by `name` or its frontmatter's `name:`, which is set to it. Throws VALIDATION
   * without a name and CONFLICT for one the board has (a built-in's included).
   */
  add(input: SaveSkillInput): BoardSkill;
  /** The name a `SKILL.md` gives itself. Throws VALIDATION when it gives none, or one a skill can't have. */
  nameIn(body: string): string;
  /** Replaces a skill's text, on every machine. A built-in changes with the app only (VALIDATION). */
  update(name: string, body: string): BoardSkill;
  /** Deletes the user's or an automation's skill. Not a built-in. */
  remove(name: string): void;
  /**
   * Keeps the skill an automation's file brought, for that automation: in place of the one it brought before, the same
   * text under any name, or under its own name (`-2`, `-3` when another skill has it). The file's frontmatter name
   * becomes the one it is kept under.
   */
  keepFromAutomation(skill: BundleSkill, automationId: string): KeptSkill;
  /** The automation was deleted: the skills it brought stay, now the user's. */
  forgetAutomation(automationId: string): void;
  /** Switches a skill on or off, a built-in too, on every machine. */
  setOn(name: string, on: boolean): BoardSkill;
  /** What every machine should have: the skills that are on. */
  toInstall(): SyncedSkill[];
  /**
   * The skill a run is told to use, as its machine should have it; null when the board holds none of that name, which is
   * one of the machine's own.
   */
  forRun(name: string): SyncedSkill | null;
  /**
   * `offReason` for the skill an automation would bring: the one the board has that `keepFromAutomation` would put it
   * in place of, or use as it is, keeps its switch. Null for one that would be new, which starts on.
   */
  offReasonKept(skill: BundleSkill, automationId: string): string | null;
  /** Why an agent told to use the skill can't, which is that it is off; null when it can, or for one the board doesn't hold. */
  offReason(name: string): string | null;
  /**
   * A skill's instructions, without its frontmatter, for a prompt that carries the skill: off too, as the prompt needs no
   * copy of it installed. Null when the board holds no skill of that name (one of a machine's own, which is installed
   * there).
   */
  instructions(name: string): string | null;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Whether `kept` is the name a skill brought as `brought` was kept by: its own, or it numbered (`-2`). */
const keptAs = (kept: string, brought: string): boolean => {
  if (same(kept, brought)) return true;
  const n = /-(\d+)$/.exec(kept)?.[1];
  return n !== undefined && same(kept, numberedSkillName(brought, Number(n)));
};

const builtins = (): BoardSkill[] =>
  builtinSkills().map((s) => ({
    name: s.name,
    description: s.description,
    body: s.file(),
    files: {},
    source: "builtin",
    automationId: null,
    updatedAt: null,
    on: true,
  }));

export function createSkillsService(core: Core): SkillsService {
  const { repos } = core;

  const off = (): string[] => (repos.settings.get(SKILLS_OFF_KEY) as string[] | undefined) ?? [];
  /** The list of those off, without `name` and with it again when it is off now. */
  const putOn = (name: string, on: boolean) => {
    const others = off().filter((n) => !same(n, name));
    if (on && others.length === off().length) return;
    repos.settings.set(SKILLS_OFF_KEY, on ? others : [...others, name].sort());
  };

  const list = (): BoardSkill[] => {
    const without = new Set(off().map((n) => n.toLowerCase()));
    return [...builtins(), ...repos.skills.all()].map((s) => ({ ...s, on: !without.has(s.name.toLowerCase()) }));
  };
  const find = (name: string): BoardSkill | null => list().find((s) => same(s.name, name)) ?? null;
  const get = (name: string): BoardSkill => {
    const skill = find(name);
    if (!skill) throw new AppError("NOT_FOUND", `The board has no skill called ${name}`);
    return skill;
  };
  const offReason = (name: string): string | null => {
    const skill = name ? find(name) : null;
    return skill && !skill.on ? `Its skill ${skill.name} is off: switch it on in Settings → Skills` : null;
  };
  /** The skill the board has that one an automation brings is kept as; `own` when its text is replaced. */
  const heldFor = (skill: BundleSkill, automationId: string): { name: string; own: boolean } | null => {
    const all = list();
    // The automation's own, brought again by a change to it: replaced in place, under the name it was kept by, which is
    // another (`-2`) when its own was taken.
    const own = all.find(
      (s) => s.source === "automation" && s.automationId === automationId && keptAs(s.name, skill.name),
    );
    if (own) return { name: own.name, own: true };
    // The same skill under its own name already (the file imported twice): that one serves.
    const taken = all.find((s) => same(s.name, skill.name));
    return taken && taken.body === withFrontmatterName(skill.body, taken.name)
      ? { name: taken.name, own: false }
      : null;
  };
  const owned = (name: string): BoardSkill => {
    const skill = get(name);
    if (skill.source === "builtin") {
      throw new AppError(
        "VALIDATION",
        `${skill.name} comes with the app and changes with it. Duplicate it to make a version of your own`,
      );
    }
    return skill;
  };

  const nameIn = (body: string): string => {
    const named = parseSkillFrontmatter(body).name;
    if (!named) {
      throw new AppError("VALIDATION", "Name the skill: give its SKILL.md a `name:` in its frontmatter, or a name");
    }
    const parsed = SkillName.safeParse(named);
    if (!parsed.success) throw new AppError("VALIDATION", `${named}: ${parsed.error.issues[0]?.message}`);
    return parsed.data;
  };

  /** The text kept for `name`: its frontmatter names it, which may make it longer than the board keeps or sends. */
  const textFor = (body: string, name: string): string => {
    const text = withFrontmatterName(body, name);
    if (text.length > SKILL_BODY_MAX) {
      throw new AppError(
        "VALIDATION",
        `${name}'s SKILL.md is over ${SKILL_BODY_MAX.toLocaleString("en")} characters once its name is set`,
      );
    }
    return text;
  };

  const copyOf = ({ name, body, files }: BoardSkill): SyncedSkill => ({ name, body, files });

  /** A new skill would take the board past what one sync sends a machine. */
  const roomForOne = () => {
    if (list().length >= SKILLS_SYNC_MAX) {
      throw new AppError("CONFLICT", `The board holds ${SKILLS_SYNC_MAX} skills, the most it sends a machine`);
    }
  };

  /**
   * Only what a machine can take: a row that doesn't parse (from a restore, a move or an older version) is left out,
   * and logged, rather than failing every machine's sync.
   */
  const sendable = (skill: SyncedSkill): SyncedSkill | null => {
    const parsed = SyncedSkill.safeParse(skill);
    if (parsed.success) return parsed.data;
    console.warn(`[skills] ${skill.name} isn't sent to machines: ${parsed.error.issues[0]?.message ?? "invalid"}`);
    return null;
  };

  return {
    list,
    find,
    get,
    nameIn,

    add(input) {
      const { name: given, body } = SaveSkillInput.parse(input);
      const name = given ?? nameIn(body);
      const taken = find(name);
      if (taken) throw new AppError("CONFLICT", `The board has a skill called ${taken.name} already`);
      roomForOne();
      const text = textFor(body, name);
      return core.write((fx) => {
        repos.skills.put({
          name,
          body: text,
          files: {},
          source: "user",
          automationId: null,
          updatedAt: core.now().toISOString(),
        });
        fx.skills();
        return get(name);
      });
    },

    update(name, body) {
      const skill = owned(name);
      const text = textFor(SaveSkillInput.shape.body.parse(body), skill.name);
      return core.write((fx) => {
        repos.skills.put({
          name: skill.name,
          body: text,
          files: skill.files,
          source: skill.source as "user" | "automation",
          automationId: skill.automationId,
          updatedAt: core.now().toISOString(),
        });
        fx.skills();
        return get(skill.name);
      });
    },

    remove(name) {
      const skill = owned(name);
      core.write((fx) => {
        repos.skills.delete(skill.name);
        // Another skill of the name starts on.
        putOn(skill.name, true);
        fx.skills();
      });
    },

    keepFromAutomation(skill, automationId) {
      return core.write((fx) => {
        const now = core.now().toISOString();
        const put = (name: string) =>
          repos.skills.put({
            name,
            body: textFor(skill.body, name),
            files: {},
            source: "automation",
            automationId,
            updatedAt: now,
          });
        const all = list();
        const held = heldFor(skill, automationId);
        if (held) {
          if (held.own) {
            put(held.name);
            fx.skills();
          }
          return { name: held.name, renamed: held.name !== skill.name };
        }
        let name = skill.name;
        for (let n = 2; all.some((s) => same(s.name, name)); n++) name = numberedSkillName(skill.name, n);
        roomForOne();
        put(name);
        fx.skills();
        return { name, renamed: name !== skill.name };
      });
    },

    forgetAutomation(automationId) {
      core.write((fx) => {
        repos.skills.forgetAutomation(automationId);
        fx.skills();
      });
    },

    setOn(name, on) {
      const skill = get(name);
      if (skill.on === on) return skill;
      return core.write((fx) => {
        putOn(skill.name, on);
        fx.skills();
        // An automation that names it can run again, or can't.
        fx.sail();
        return get(skill.name);
      });
    },

    toInstall: () =>
      list()
        .flatMap((skill) => (skill.on && sendable(copyOf(skill))) || [])
        .slice(0, SKILLS_SYNC_MAX),

    forRun(name) {
      const skill = find(name);
      return skill && sendable(copyOf(skill));
    },

    offReason,

    offReasonKept: (skill, automationId) => offReason(heldFor(skill, automationId)?.name ?? ""),

    instructions(name) {
      const skill = find(name);
      return skill && skillInstructions(skill.body);
    },
  };
}

import {
  builtinSkills,
  numberedSkillName,
  parseSkillFrontmatter,
  SaveSkillInput,
  SetMachineSkillInput,
  SKILL_BODY_MAX,
  SkillName,
  SKILLS_SYNC_MAX,
  skillInstructions,
  SyncedSkill,
  withFrontmatterName,
  type BoardSkill,
  type BundleSkill,
  type MachineSkillChoice,
} from "@repo/contracts";
import { AppError } from "../errors.ts";
import type { Core } from "./core.ts";

// The skills Cortex holds and installs on every machine (docs/features/mcp.md#the-boards-skills): the built-ins, read
// from the app; the user's own; and those automations' files brought. Each machine gets them all, unless the user
// switched one off there or gave it that machine's own text. Machines are sent the list by the fleet's skill sync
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
  /** Replaces a skill's text. A built-in changes with the app only: give a machine its own text instead (VALIDATION). */
  update(name: string, body: string): BoardSkill;
  /** Deletes the user's or an automation's skill, and every machine's choice for it. Not a built-in. */
  remove(name: string): void;
  /**
   * Keeps the skill an automation's file brought, for that automation: in place of the one it brought before, the same
   * text under any name, or under its own name (`-2`, `-3` when another skill has it). The file's frontmatter name
   * becomes the one it is kept under.
   */
  keepFromAutomation(skill: BundleSkill, automationId: string): KeptSkill;
  /** The automation was deleted: the skills it brought stay, now the user's. */
  forgetAutomation(automationId: string): void;
  /** Forgets the machines' choices for skills that are gone: another board deleted them. */
  forgetGone(): void;
  /** The choices made for a machine; a skill without one goes there as the board has it. */
  choices(machineId: string): MachineSkillChoice[];
  /** Sets what the machine gets of a skill: the board's text (`default`), none, or its own. */
  setChoice(machineId: string, name: string, input: SetMachineSkillInput): MachineSkillChoice[];
  /** The machine's effective set: every skill, as its choice says, with the text it should have. */
  forMachine(machineId: string): SyncedSkill[];
  /**
   * The skill a run on the machine is told to use, as the machine should have it; null when the board holds none of
   * that name (one of the machine's own) or the machine has it off.
   */
  forRun(machineId: string, name: string): SyncedSkill | null;
  /**
   * A skill's instructions, without its frontmatter, for a prompt that carries the skill: the run's machine's text for
   * it when that machine is known and has one, else the board's. Null when the board holds no skill of that name (one
   * of a machine's own, which is installed there).
   */
  instructions(name: string, machineId?: string | null): string | null;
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
  }));

export function createSkillsService(core: Core): SkillsService {
  const { repos } = core;

  const list = (): BoardSkill[] => [...builtins(), ...repos.skills.all()];
  const find = (name: string): BoardSkill | null => list().find((s) => same(s.name, name)) ?? null;
  const get = (name: string): BoardSkill => {
    const skill = find(name);
    if (!skill) throw new AppError("NOT_FOUND", `The board has no skill called ${name}`);
    return skill;
  };
  const owned = (name: string): BoardSkill => {
    const skill = get(name);
    if (skill.source === "builtin") {
      throw new AppError(
        "VALIDATION",
        `${skill.name} comes with the app and changes with it. Give a machine its own text for it instead`,
      );
    }
    return skill;
  };

  const effective = (skill: BoardSkill, choice: MachineSkillChoice | undefined): SyncedSkill | null => {
    if (choice?.mode === "off") return null;
    const body = choice?.mode === "override" && choice.body ? choice.body : skill.body;
    return { name: skill.name, body, files: skill.files };
  };

  const choicesOf = (machineId: string) => new Map(repos.skillChoices.of(machineId).map((c) => [c.name, c]));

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

    add(input) {
      const { name: given, body } = SaveSkillInput.parse(input);
      const named = given ?? parseSkillFrontmatter(body).name;
      if (!named) {
        throw new AppError("VALIDATION", "Name the skill: give its SKILL.md a `name:` in its frontmatter, or a name");
      }
      const parsed = SkillName.safeParse(named);
      if (!parsed.success) throw new AppError("VALIDATION", `${named}: ${parsed.error.issues[0]?.message}`);
      const name = parsed.data;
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
        repos.skillChoices.forget(skill.name);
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
        // The automation's own, brought again by a change to it: replaced in place, under the name it was kept by,
        // which is another (`-2`) when its own was taken.
        const own = all.find(
          (s) => s.source === "automation" && s.automationId === automationId && keptAs(s.name, skill.name),
        );
        if (own) {
          put(own.name);
          fx.skills();
          return { name: own.name, renamed: own.name !== skill.name };
        }
        const taken = all.find((s) => same(s.name, skill.name));
        // The same skill under its own name already (the file imported twice): that one serves.
        if (taken && taken.body === withFrontmatterName(skill.body, taken.name)) {
          return { name: taken.name, renamed: taken.name !== skill.name };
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

    forgetGone() {
      const held = new Set(list().map((s) => s.name));
      const gone = repos.skillChoices.names().filter((name) => !held.has(name));
      if (gone.length > 0) core.write(() => gone.forEach((name) => repos.skillChoices.forget(name)));
    },

    choices: (machineId) => repos.skillChoices.of(machineId),

    setChoice(machineId, name, input) {
      const choice = SetMachineSkillInput.parse(input);
      const skill = get(name);
      // A machine that is gone can't have a choice: its row would outlive it.
      if (!repos.fleet.get(machineId)) throw new AppError("NOT_FOUND", `No machine ${machineId}`);
      return core.write((fx) => {
        if (choice.mode === "default") repos.skillChoices.clear(machineId, skill.name);
        else {
          repos.skillChoices.set(machineId, {
            name: skill.name,
            mode: choice.mode,
            body: choice.mode === "override" ? textFor(choice.body, skill.name) : null,
            updatedAt: core.now().toISOString(),
          });
        }
        fx.skills();
        return repos.skillChoices.of(machineId);
      });
    },

    forMachine(machineId) {
      const choices = choicesOf(machineId);
      return list()
        .flatMap((skill) => {
          const copy = effective(skill, choices.get(skill.name));
          return (copy && sendable(copy)) ?? [];
        })
        .slice(0, SKILLS_SYNC_MAX);
    },

    forRun(machineId, name) {
      const skill = find(name);
      const copy = skill ? effective(skill, choicesOf(machineId).get(skill.name)) : null;
      return copy && sendable(copy);
    },

    instructions(name, machineId) {
      const skill = find(name);
      if (!skill) return null;
      // A machine that has it off gets the board's text: the run was told to use it.
      const copy = (machineId ? effective(skill, choicesOf(machineId).get(skill.name)) : null) ?? skill;
      return skillInstructions(copy.body);
    },
  };
}

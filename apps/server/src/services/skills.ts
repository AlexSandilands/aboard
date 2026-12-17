import {
  builtinSkills,
  parseSkillFrontmatter,
  SaveSkillInput,
  SetMachineSkillInput,
  SkillName,
  skillInstructions,
  withFrontmatterName,
  type BoardSkill,
  type BundleSkill,
  type MachineSkillChoice,
  type SyncedSkill,
} from "@repo/contracts";
import { AppError } from "../errors.ts";
import type { Core } from "./core.ts";

// The skills Cortex holds and installs on every machine (docs/features/mcp.md#the-boards-skills): the built-ins, read
// from the app; the user's own; and those automations' files brought. Each machine gets them all, unless the user
// switched one off there or gave it that machine's own text. Machines are sent the list by the fleet's skill sync
// (integrations/fleet/skillSyncs.ts), which follows `skills.changed`.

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

  const choicesOf = (machineId: string) => new Map(repos.skills.choices(machineId).map((c) => [c.name, c]));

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
      return core.write((fx) => {
        repos.skills.put({
          name,
          body: withFrontmatterName(body, name),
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
      const text = SaveSkillInput.shape.body.parse(body);
      return core.write((fx) => {
        repos.skills.put({
          name: skill.name,
          body: withFrontmatterName(text, skill.name),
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
        fx.skills();
      });
    },

    keepFromAutomation(skill, automationId) {
      return core.write((fx) => {
        const now = core.now().toISOString();
        const put = (name: string) =>
          repos.skills.put({
            name,
            body: withFrontmatterName(skill.body, name),
            files: {},
            source: "automation",
            automationId,
            updatedAt: now,
          });
        const all = list();
        const taken = all.find((s) => same(s.name, skill.name));
        // The automation's own, brought again by a change to it: replaced in place.
        if (taken?.source === "automation" && taken.automationId === automationId) {
          put(taken.name);
          fx.skills();
          return { name: taken.name, renamed: taken.name !== skill.name };
        }
        // The same skill under its own name already (the file imported twice): that one serves.
        if (taken && taken.body === withFrontmatterName(skill.body, taken.name)) {
          return { name: taken.name, renamed: taken.name !== skill.name };
        }
        let name = skill.name;
        for (let n = 2; all.some((s) => same(s.name, name)); n++) name = `${skill.name}-${n}`;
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

    choices: (machineId) => repos.skills.choices(machineId),

    setChoice(machineId, name, input) {
      const choice = SetMachineSkillInput.parse(input);
      const skill = get(name);
      // A machine that is gone can't have a choice: its row would outlive it.
      if (!repos.fleet.get(machineId)) throw new AppError("NOT_FOUND", `No machine ${machineId}`);
      return core.write((fx) => {
        if (choice.mode === "default") repos.skills.clearChoice(machineId, skill.name);
        else {
          repos.skills.setChoice(machineId, {
            name: skill.name,
            mode: choice.mode,
            body: choice.mode === "override" ? withFrontmatterName(choice.body, skill.name) : null,
            updatedAt: core.now().toISOString(),
          });
        }
        fx.skills();
        return repos.skills.choices(machineId);
      });
    },

    forMachine(machineId) {
      const choices = choicesOf(machineId);
      return list().flatMap((skill) => effective(skill, choices.get(skill.name)) ?? []);
    },

    forRun(machineId, name) {
      const skill = find(name);
      return skill ? effective(skill, choicesOf(machineId).get(skill.name)) : null;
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

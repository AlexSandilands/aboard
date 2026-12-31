import { z } from "zod";
import { SKILL_BODY_MAX, SkillName } from "../skillSync.ts";
import { command } from "./define.ts";

// The board's skills, and deciding on the changes agents suggest. Reading and suggesting them is in automations.ts. A
// skill decides what every agent does, so a change to one always waits for a yes on the board, where its text is read.

const skill = SkillName.describe("The skill, by its name. `skills list` has them.");
const body = z.string().min(1).max(SKILL_BODY_MAX);
const machine = z.string().trim().min(1).max(100).optional().describe("Only this machine, by its name or id.");
const suggestion = z
  .string()
  .trim()
  .min(4)
  .max(200)
  .describe("The suggestion, by its id or the start of it, or by what it changes. `suggestions list` has them.");

export const SKILL_COMMANDS = [
  command({
    name: "skills list",
    group: "automations",
    summary: "List the board's skills, and what each machine has of them",
    keywords: ["prompts", "instructions", "installed"],
    board: "one",
  }),
  command({
    name: "skills show",
    group: "automations",
    summary: "Print a skill's text",
    keywords: ["read", "prompt"],
    examples: [{ run: "skills show review", does: "Print it; `> SKILL.md` after it saves it" }],
    input: { skill },
    positionals: ["skill"],
    flags: { skill: { value: "skill" } },
    board: "one",
  }),
  command({
    name: "skills add",
    group: "automations",
    summary: "Add a skill, which every machine gets",
    details:
      "It waits for your yes on the board whoever adds it, with its whole text to read. It is named by the `name:` at the top of the file, unless `--name` is given.",
    keywords: ["new", "create", "install"],
    examples: [{ run: "skills add --file SKILL.md", does: "Add the one in a file" }],
    input: {
      body: body.describe("The skill's text, as its SKILL.md has it."),
      name: SkillName.optional().describe("What to call it."),
    },
    flags: { body: { value: "text", file: "file" }, name: { value: "name" } },
    right: "alwaysAsks",
    changes: true,
    board: "one",
  }),
  command({
    name: "skills edit",
    group: "automations",
    summary: "Change a skill's text on every machine, or switch it on or off",
    details:
      "It waits for your yes on the board whoever changes it, with the text before and after. One that comes with the app can only be switched on and off.",
    keywords: ["update", "change", "enable", "disable"],
    examples: [
      { run: "skills edit review --file SKILL.md", does: "Take the text in a file" },
      { run: "skills edit review off", does: "Take it off every machine, and keep it" },
    ],
    input: {
      skill,
      switch: z.enum(["on", "off"]).optional().describe("Whether machines have it."),
      body: body.optional().describe("Its whole new text."),
    },
    positionals: ["skill", "switch"],
    flags: { skill: { value: "skill" }, switch: { value: "on|off" }, body: { value: "text", file: "file" } },
    right: "alwaysAsks",
    changes: true,
    board: "one",
  }),
  command({
    name: "skills remove",
    group: "automations",
    summary: "Delete a skill, from every machine too",
    keywords: ["delete", "uninstall"],
    input: { skill },
    positionals: ["skill"],
    flags: { skill: { value: "skill" } },
    right: "alwaysAsks",
    changes: true,
    board: "one",
  }),
  command({
    name: "skills sync",
    group: "automations",
    summary: "Send the board's skills to the machines now",
    details:
      "A copy somebody changed on a machine stays as it is. `--overwrite` puts the board's in its place, and an agent's waits for your yes then.",
    keywords: ["install", "update", "push"],
    input: {
      machine,
      overwrite: z.array(SkillName).max(200).optional().describe("A skill to write over a copy changed there."),
    },
    flags: { machine: { short: "m", value: "name" }, overwrite: { value: "skill" } },
    changes: true,
    board: "one",
  }),
  command({
    name: "suggestions accept",
    group: "automations",
    summary: "Accept a change an agent suggested to a prompt or skill",
    details:
      "It waits for your yes on the board whoever accepts it, with the text before and after, as it changes what agents do.",
    keywords: ["apply", "approve"],
    input: { suggestion },
    positionals: ["suggestion"],
    flags: { suggestion: { value: "suggestion" } },
    right: "alwaysAsks",
    changes: true,
    board: "one",
  }),
  command({
    name: "suggestions reject",
    group: "automations",
    summary: "Reject a change an agent suggested",
    keywords: ["decline", "dismiss"],
    input: { suggestion },
    positionals: ["suggestion"],
    flags: { suggestion: { value: "suggestion" } },
    right: "agentAsks",
    changes: true,
    board: "one",
  }),
] as const;

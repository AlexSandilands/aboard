import { z } from "zod";
import { MAX_BRANCH_NAME } from "../delivery.ts";
import { PROJECT_CHECKS_MAX, WrittenProjectCheck } from "../projectChecks.ts";
import { TargetBranchName } from "../schemas.ts";
import { command } from "./define.ts";
import { projectRefField } from "./fields.ts";
import { machineNames } from "./toolFields.ts";

// A project's settings, as the board's project page has them. Listing and adding one are in look.ts.

const project = { value: "project" } as const;
const checkId = z.string().trim().min(1).max(40);

export const PROJECT_COMMANDS = [
  command({
    name: "projects set",
    group: "look",
    summary: "Change a project: its name, repository, machine, branch, skills or reviewer",
    details:
      "What isn't given stays as it is, and `none` follows the board again where it can. An archived project keeps everything, and `projects add` with its repository brings it back.",
    keywords: ["edit", "rename", "archive", "configure", "machine", "branch"],
    examples: [
      { run: "projects set Aboard --machine engine", does: "Run its tasks on engine" },
      { run: "projects set Aboard --branch develop", does: "Start from and merge into another branch" },
      { run: "projects set Aboard --archive", does: "Take it off the board" },
    ],
    input: {
      projectId: projectRefField,
      name: z.string().trim().min(1).max(200).optional().describe("What the board calls it."),
      newRepository: z.string().trim().min(1).max(500).optional().describe("Its repository's address."),
      machine: z
        .string()
        .trim()
        .min(1)
        .nullable()
        .optional()
        .describe("The machine its tasks run on, by name, or `any` for whichever has room."),
      machines: machineNames.optional().describe("One of the machines the board may pick from."),
      exceptMachines: machineNames.optional().describe("A machine the board may not pick."),
      targetBranch: TargetBranchName.nullable()
        .optional()
        .describe("The branch its tasks start from and go into. `projects branches` lists them."),
      reviewSkill: z.string().trim().min(1).max(200).nullable().optional().describe("The skill its reviewers follow."),
      planSkill: z
        .string()
        .trim()
        .min(1)
        .max(200)
        .nullable()
        .optional()
        .describe("The skill its tasks are planned with."),
      reviewModel: z
        .string()
        .trim()
        .min(1)
        .max(300)
        .nullable()
        .optional()
        .describe("What its local reviews run on, such as `tier:deep`. `models list` has them."),
      icon: z.string().trim().min(1).max(32).nullable().optional().describe("An emoji, shown beside its name."),
      archive: z.boolean().optional().describe("Take it off the board, with its tasks."),
    },
    positionals: ["projectId"],
    flags: {
      projectId: project,
      name: { value: "name" },
      newRepository: { name: "repository", value: "address" },
      machine: { short: "m", value: "name" },
      machines: { name: "one-of", value: "machine" },
      exceptMachines: { name: "not-on", value: "machine" },
      targetBranch: { name: "branch", value: "branch" },
      reviewSkill: { value: "skill" },
      planSkill: { value: "skill" },
      reviewModel: { value: "model" },
      icon: { value: "emoji" },
    },
    right: "agentAsks",
    spokenYes: true,
    changes: true,
    board: "one",
  }),
  command({
    name: "projects order",
    group: "look",
    summary: "Put projects in another order on the board",
    details: "The ones named come first, in this order. The others follow as they were.",
    keywords: ["sort", "move", "lanes"],
    examples: [{ run: 'projects order Aboard "Side project"', does: "These two at the top" }],
    input: { projects: z.array(projectRefField).min(1).max(200).describe("The projects, by name, repository or id.") },
    positionals: ["projects"],
    flags: { projects: { ...project, about: "A project, by its name, repository or id." } },
    right: "agentAsks",
    spokenYes: true,
    changes: true,
    board: "one",
  }),
  command({
    name: "projects delete",
    group: "look",
    summary: "Delete a project with all its tasks, for good",
    details: "`projects set <project> --archive` hides it and keeps everything.",
    input: { projectId: projectRefField },
    positionals: ["projectId"],
    flags: { projectId: project },
    right: "alwaysAsks",
    changes: true,
    board: "one",
  }),
  command({
    name: "projects branches",
    group: "look",
    summary: "List the branches of a project's repository",
    keywords: ["git", "target"],
    input: {
      projectId: projectRefField,
      search: z.string().trim().max(MAX_BRANCH_NAME).optional().describe("Only those whose name has this."),
    },
    positionals: ["projectId"],
    flags: { projectId: project, search: { short: "s", value: "text" } },
    board: "one",
  }),
  command({
    name: "projects checks show",
    group: "look",
    summary: "Show what a project needs on a machine, and how each machine stands",
    keywords: ["checklist", "tools", "versions", "setup"],
    input: { projectId: projectRefField },
    positionals: ["projectId"],
    flags: { projectId: project },
    board: "one",
  }),
  command({
    name: "projects checks run",
    group: "look",
    summary: "Check now what a project needs, on each machine it is set up on",
    keywords: ["checklist", "again"],
    input: { projectId: projectRefField },
    positionals: ["projectId"],
    flags: { projectId: project },
    changes: true,
    board: "one",
  }),
  command({
    name: "projects checks set",
    group: "look",
    summary: "Change what a project is checked for, or switch its checks on or off",
    details:
      "A check asks a tool for its version, or a package manager for a setting, and nothing else. A file of them is a list in JSON, in place of the one there is: each has a `label`, a `program` and its `args`, and may have `expect` (`minVersion`, `stdoutMatches`, `exitCode`) and a `fix` to show. `projects checks show --json` prints the list as it is.",
    keywords: ["checklist", "accept"],
    examples: [
      { run: "projects checks set Aboard --accept 1a2b3c4d", does: "Take a check an agent proposed" },
      { run: "projects checks set Aboard --file checks.json", does: "Take the list in a file" },
      { run: "projects checks set Aboard off", does: "Check nothing" },
    ],
    input: {
      projectId: projectRefField,
      switch: z.enum(["on", "off"]).optional().describe("Whether the checks run."),
      checks: z.array(WrittenProjectCheck).max(PROJECT_CHECKS_MAX).optional().describe("The whole list, as JSON."),
      accept: z.array(checkId).max(PROJECT_CHECKS_MAX).optional().describe("A proposed check to take, by its id."),
      remove: z.array(checkId).max(PROJECT_CHECKS_MAX).optional().describe("A check to take off, by its id."),
    },
    positionals: ["projectId", "switch"],
    flags: {
      projectId: project,
      switch: { value: "on|off" },
      checks: { value: "json", file: "file" },
      accept: { value: "check" },
      remove: { value: "check" },
    },
    right: "agentAsks",
    spokenYes: true,
    changes: true,
    board: "one",
  }),
] as const;

import { z } from "zod";
import { StepStatus } from "../schemas.ts";
import { command } from "./define.ts";
import { actorField, projectFlags, stepField, taskField, typedTask } from "./fields.ts";
import { planFlags } from "./taskChanges.ts";
import {
  deliveryBranchField,
  deliveryField,
  labelsField,
  linksField,
  linksFieldOnCortex,
  planInputFields,
  projectFields,
  t3ThreadField,
  t3ThreadFieldOnCortex,
  tierInput,
} from "./toolFields.ts";
import type { McpPlace } from "./define.ts";

const setInput = {
  task: taskField,
  ...planInputFields,
  allowDeletes: z
    .boolean()
    .optional()
    .describe(
      "Set true to let this call delete steps with progress (any status but todo) or notes, or whole phases while keeping other steps. Without it such a call is refused.",
    ),
  actor: actorField,
};
const editInput = {
  task: taskField,
  steps: z
    .array(
      z.object({
        step: stepField,
        status: StepStatus.optional(),
        title: z.string().min(1).optional(),
        notes: z.string().optional().describe("Replaces the step notes (markdown). Empty string clears them."),
        appendNotes: z.string().optional().describe("Appended to existing notes as a new paragraph."),
        move: z
          .object({
            phase: z.string().optional().describe('Phase number ("2") or phase id to move to (appended at the end).'),
            before: z.string().optional().describe("Step ref to place this step directly before."),
            after: z.string().optional().describe("Step ref to place this step directly after."),
          })
          .optional()
          .describe(
            "Move the step. Pass phase, or before/after (the step goes to that step's phase), or phase with before/after.",
          ),
      }),
    )
    .optional()
    .describe("Steps to change. Each needs at least one change besides `step`."),
  phases: z
    .array(
      z.object({
        phase: z.string().min(1).describe('Phase number ("2") or phase id.'),
        title: z.string().min(1),
      }),
    )
    .optional()
    .describe("Phases to rename."),
  actor: actorField,
};
const stepsInput = {
  task: taskField,
  phase: z.string().optional().describe('Phase number ("2") or phase id. Defaults to the last phase.'),
  newPhase: z.string().optional().describe("Title of a new phase to create (appended) and add the steps to."),
  steps: z
    .array(z.object({ title: z.string().min(1), notes: z.string().optional(), status: StepStatus.optional() }))
    .min(1),
  actor: actorField,
};
const epicInput = ({ onMachine }: Pick<McpPlace, "onMachine">) => ({
  title: z.string().min(1).describe("Short name for the feature."),
  description: z.string().optional().describe("Markdown: the goal, scope and how the tasks fit together."),
  ...projectFields,
  tasks: z
    .array(z.string().min(1))
    .optional()
    .describe('Existing tasks to put in the epic: "#42", "42" or uuids, all in the same project.'),
  links: onMachine ? linksField : linksFieldOnCortex,
  labels: labelsField.optional(),
  t3Thread: (onMachine ? t3ThreadField : t3ThreadFieldOnCortex).optional(),
  delivery: deliveryField.optional(),
  deliveryBranch: deliveryBranchField.optional(),
  actor: actorField,
});

export const PLAN_COMMANDS = [
  command({
    name: "plan show",
    group: "plans",
    summary: "Show a task's plan: its steps, their status and notes",
    keywords: ["steps", "progress", "markdown"],
    examples: [{ run: "plan show 42 --markdown", does: "Its steps as `plan set` takes them, to change in a file" }],
    input: {
      task: taskField,
      markdown: z
        .boolean()
        .optional()
        .describe("Only the phases and steps, as the Markdown `plan set` reads, with their status and notes."),
    },
    positionals: ["task"],
    flags: { task: { about: typedTask } },
    board: "task",
  }),
  command({
    name: "plan set",
    group: "plans",
    summary: "Give a task its plan, in place of the one it has",
    details:
      "Steps that the new plan doesn't have are deleted. When some of them were started or have notes, that takes `--allow-deletes`. `plan edit` changes a plan without deleting.",
    keywords: ["write", "replace", "markdown"],
    examples: [{ run: "plan set 42 --file plan.md --tier standard", does: "Take the plan from a Markdown file" }],
    input: { ...setInput, ...tierInput },
    positionals: ["task"],
    flags: {
      ...planFlags,
      task: { about: typedTask },
      allowDeletes: { about: "Delete steps that were started or have notes too." },
      actor: { hidden: true },
    },
    changes: true,
    board: "task",
    mcp: {
      name: "set_plan",
      title: "Set (replace) the plan",
      description: () =>
        "REPLACES the task's whole plan: every phase or step you don't pass back with its id is deleted, along with " +
        "its status and notes. To change an existing plan use update_plan (edit notes, move steps, rename phases, " +
        "several changes at once), update_step (one step) or add_steps (append). Use set_plan to write the first plan or " +
        "to deliberately rewrite one: give structured `phases` or a `markdown` checklist, plus optional `context` " +
        "(approach, decisions). A good plan has phases with 3-8 concrete, verifiable steps each. When rewriting, pass " +
        "the phase/step ids from get_task to keep their statuses and notes. A call that would delete steps with " +
        "progress (any status but todo) or notes, or a whole phase while keeping other steps, is refused unless you " +
        "pass `allowDeletes: true`. A task needs a plan before it can leave Backlog. Set `suggestedModel` to the " +
        "tier the implementing session should use; omit it on a rewrite to keep the current one. If the task has " +
        "no labels, the result asks you to suggest some: propose 1-3 to the user and apply them with update_task " +
        "once they agree.",
      input: () => setInput,
      hints: {
        CONFLICT:
          "set_plan replaces the whole plan. To change steps in place use update_plan (status, notes, titles, moves, " +
          "phase renames), update_step or add_steps. If you really mean to drop these steps, call set_plan again " +
          "with allowDeletes: true.",
      },
      agents: true,
      apps: true,
      askFirst: true,
    },
  }),
  command({
    name: "plan edit",
    group: "plans",
    summary: "Move and rename steps and phases, or change several steps at once",
    details:
      "Steps and phases go by the numbers `plan show` gives them, as they are before the command: a step that moves doesn't change the number of another one named with it. All of it is done, or nothing. For one step's status, notes or screenshots, use `step`.",
    keywords: ["reorder", "rename", "steps"],
    examples: [
      { run: 'plan edit 42 --move "2.3 before 2.1" --rename "2=Build"', does: "Move a step, and rename a phase" },
      { run: "plan edit 42 --status 1.1=done --status 1.2=skipped", does: "Change two steps" },
    ],
    input: {
      ...editInput,
      move: z
        .array(
          z
            .string()
            .regex(/^\S+ (?:before|after|phase) \S+$/, "Say where: `2.3 before 2.1`, `2.3 after 1.2` or `2.3 phase 1`"),
        )
        .optional()
        .describe("A step and where it goes: `2.3 before 2.1`, `2.3 after 1.2`, or `2.3 phase 1`."),
      rename: z
        .array(z.string().regex(/^[^\s=]+=.*\S/, "Say what and its new title: `2.3=Write the guide`"))
        .optional()
        .describe("A step or a phase and its new title: `2.3=Write the guide`, `2=Build`."),
      status: z
        .array(
          z
            .string()
            .regex(/^[^\s=]+=(?:todo|in_progress|done|blocked|skipped)$/, "Say which step and its status: `2.3=done`"),
        )
        .optional()
        .describe("A step and its status: `2.3=done`."),
    },
    positionals: ["task"],
    flags: {
      task: { about: typedTask },
      move: { value: "step and where" },
      rename: { value: "number=title" },
      status: { short: "s", value: "step=status" },
      steps: {
        value: "json",
        file: "file",
        about:
          'Changes to steps as a JSON list. Each has `step`, its number, and what changes: `status`, `title`, `notes` (in place of its notes), `appendNotes` or `move`, with `phase`, `before` or `after`: `[{"step": "2.3", "notes": "Careful"}]`.',
      },
      phases: { value: "json", about: 'New titles for phases as a JSON list: `[{"phase": "2", "title": "Build"}]`.' },
      actor: { hidden: true },
    },
    changes: true,
    board: "task",
    mcp: {
      name: "update_plan",
      title: "Update the plan in place",
      description: () =>
        "Change several steps and phases of an existing plan in one call, without touching anything else: set or " +
        "append notes, rename steps, move steps within or between phases, rename phases, or change several statuses " +
        "that really did change together. Not for catching up: update each step with update_step as you start and " +
        "finish it, because steps that go straight from todo to done leave the board showing no progress. Unlike set_plan " +
        "it never deletes. All references (the 'phase.step' labels from get_task, step ids, phase numbers) refer to " +
        "the plan as it was before the call, so a move in the same call doesn't renumber later labels. All-or-nothing: " +
        "if any reference or move is invalid nothing is changed.",
      input: () => editInput,
      agents: true,
      apps: true,
    },
  }),
  command({
    name: "plan add",
    group: "plans",
    summary: "Add steps to a task's plan",
    keywords: ["step", "phase", "append"],
    examples: [
      { run: 'plan add 42 "Update the guide"', does: "Add a step to the last phase" },
      { run: 'plan add 42 "Test it" "Ship it" --new-phase Finish', does: "Add two in a new phase" },
    ],
    input: {
      ...stepsInput,
      steps: stepsInput.steps.optional(),
      titles: z.array(z.string().min(1)).min(1).optional().describe("The steps, each in quotes."),
    },
    positionals: ["task", "titles"],
    flags: {
      task: { about: typedTask },
      titles: { value: "step" },
      phase: { value: "number", about: "The phase they go in, by its number. The last one unless set." },
      newPhase: { value: "title", about: "A new phase to put them in, at the end." },
      steps: { value: "json", about: "Steps as JSON, each with a title, and notes and a status if they have them." },
      actor: { hidden: true },
    },
    changes: true,
    board: "task",
    mcp: {
      name: "add_steps",
      title: "Append steps",
      description: () =>
        "Append steps to an existing phase (by 1-based number or id), or to a new phase when `newPhase` is given. " +
        "Use it when you discover extra work mid-task instead of rewriting the whole plan, such as a small related " +
        "fix of more than a few lines that you are making as you go.",
      input: () => stepsInput,
      agents: true,
      apps: true,
    },
  }),
  command({
    name: "epics list",
    group: "plans",
    summary: "List the epics that aren't done, with how far each one is",
    input: { ...projectFields, all: z.boolean().optional().describe("Those that are done too.") },
    flags: projectFlags,
    board: "one",
  }),
  command({
    name: "epics show",
    group: "plans",
    summary: "Show how every task in an epic is getting on",
    input: { task: taskField.describe('The epic: "#12", "12" or its uuid.') },
    positionals: ["task"],
    flags: { task: { value: "epic", about: "The epic's number, or its id." } },
    board: "task",
    mcp: {
      name: "epic_overview",
      title: "Epic overview",
      description: () =>
        "How every task in an epic is getting on, in one call: each task's status, progress and current step, " +
        "anything needing attention (blocked steps, failing PRs, open review findings), its review round, its live " +
        "T3 thread, its latest note and its newest activity. Use it to monitor an epic's tasks, however they were " +
        "started (T3 threads, subagents or sessions the user opened), and which of them start_task_thread can start " +
        "now, on which machine, as a T3 Code thread or only a CLI session. get_task on the epic shows the same list.",
      agents: true,
      apps: true,
    },
  }),
  command({
    name: "epics create",
    group: "plans",
    summary: "Create an epic, for the tasks of a large feature",
    details: "In a repository's folder, it goes to that repository's project. Name another with `--project`.",
    keywords: ["new", "add", "group", "feature"],
    examples: [{ run: 'epics create "One-page checkout" --task 4 --task 5', does: "Group two tasks" }],
    input: epicInput({ onMachine: true }),
    positionals: ["title"],
    flags: {
      ...projectFlags,
      repository: { folder: true },
      title: { about: "A short name for the feature." },
      description: {
        short: "d",
        value: "text",
        file: "description-file",
        about: "The goal, and what belongs to it, in Markdown.",
      },
      tasks: { name: "task", short: "t", value: "task", about: "A task to put in it." },
      links: { name: "link", value: "link", about: "A ticket's key or an address to link." },
      labels: { name: "label", short: "l", value: "label", about: "A label." },
      t3Thread: { hidden: true },
      delivery: { about: "Whether its tasks go to main one by one, or through a branch of the epic's own." },
      deliveryBranch: {
        value: "branch",
        about: "With a branch of its own: one that exists, to use instead of a new one.",
      },
      actor: { hidden: true },
    },
    changes: true,
    board: "one",
    mcp: {
      name: "create_epic",
      title: "Create an epic",
      description: ({ onMachine }) =>
        "Create an epic: a large feature that groups several tasks in one project, shown as a band across the " +
        "columns its tasks are in. An epic has no plan and no column of its own: its tasks carry the plans, and its " +
        "status follows them (the furthest-back open task sets it; Done once they all are). Pass tasks to put " +
        'existing tasks in it now; add new ones later with create_task or add_to_backlog (epic: "#N"). Epics don\'t ' +
        "nest. " +
        (!onMachine ? "" : "Link the T3 thread that will coordinate it by passing its id in links. ") +
        "Pass delivery only once the user has chosen " +
        "how its tasks are delivered (pull requests to main, or an integration branch).",
      input: epicInput,
      agents: true,
      apps: true,
    },
  }),
] as const;

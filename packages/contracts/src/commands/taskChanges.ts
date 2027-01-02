import { z } from "zod";
import { TaskResolution, TaskStatusInput } from "../schemas.ts";
import { type CommandFlag, command, type McpPlace } from "./define.ts";
import { actorField, projectFlags, taskField, typedTask } from "./fields.ts";
import {
  tierInput,
  autoMergeField,
  blockedByField,
  cameFromField,
  checkWithUserField,
  deliveryBranchField,
  deliveryField,
  dueDateField,
  epicField,
  exceptMachinesField,
  generalField,
  labelsField,
  linksField,
  linksFieldOnCortex,
  machineField,
  machinesField,
  manualField,
  operationModelsField,
  planInputFields,
  priorityField,
  projectFields,
  prReviewersField,
  reviewModelField,
  RICH_MARKDOWN_HINT,
  sailField,
  suggestedModelField,
  t3ThreadField,
  t3ThreadFieldOnCortex,
  targetBranchField,
} from "./toolFields.ts";

const addInput = ({ onMachine }: Pick<McpPlace, "onMachine">) => ({
  title: z.string().min(1).describe("Short imperative title."),
  description: z
    .string()
    .optional()
    .describe("Markdown: what and why, enough context for someone picking it up later."),
  ...projectFields,
  general: generalField,
  epic: epicField.optional(),
  blockedBy: blockedByField.optional(),
  links: onMachine ? linksField : linksFieldOnCortex,
  labels: labelsField.optional(),
  sail: sailField.optional(),
  checkWithUser: checkWithUserField.optional(),
  autoMerge: autoMergeField.optional(),
  priority: priorityField.optional(),
  targetBranch: targetBranchField.optional(),
  manual: manualField.optional(),
  machine: machineField.optional(),
  machines: machinesField.optional(),
  exceptMachines: exceptMachinesField.optional(),
  t3Thread: (onMachine ? t3ThreadField : t3ThreadFieldOnCortex).optional(),
  cameFrom: cameFromField,
  actor: actorField,
});
const createInput = ({ onMachine }: Pick<McpPlace, "onMachine">) => ({
  title: z.string().min(1).describe("Short imperative title."),
  description: z.string().optional().describe(`Markdown: what and why. ${RICH_MARKDOWN_HINT}`),
  ...projectFields,
  general: generalField,
  epic: epicField.optional(),
  blockedBy: blockedByField.optional(),
  ...planInputFields,
  links: onMachine ? linksField : linksFieldOnCortex,
  labels: labelsField.optional(),
  sail: sailField.optional(),
  checkWithUser: checkWithUserField.optional(),
  autoMerge: autoMergeField.optional(),
  priority: priorityField.optional(),
  targetBranch: targetBranchField.optional(),
  manual: manualField.optional(),
  machine: machineField.optional(),
  machines: machinesField.optional(),
  exceptMachines: exceptMachinesField.optional(),
  t3Thread: (onMachine ? t3ThreadField : t3ThreadFieldOnCortex).optional(),
  cameFrom: cameFromField,
  actor: actorField,
});

const updateInput = {
  task: taskField,
  title: z.string().min(1).optional(),
  description: z.string().optional().describe(`Replaces the description (Markdown). ${RICH_MARKDOWN_HINT}`),
  planContext: z.string().optional().describe(`Replaces the plan context (Markdown). ${RICH_MARKDOWN_HINT}`),
  moveToProjectId: z.string().optional().describe("Moves the task to this project. Omit unless you mean to move it."),
  moveToWorkspacePath: z
    .string()
    .optional()
    .describe("Moves the task to the existing project for this workspace path. Omit unless you mean to move it."),
  moveToRepository: z
    .string()
    .optional()
    .describe("Moves the task to the existing project of this repository. Omit unless you mean to move it."),
  archived: z
    .boolean()
    .optional()
    .describe(
      "Archives or unarchives the task. An epic needs no open tasks to be archived; it takes its Done tasks " +
        "along, and unarchiving it brings back the ones archived with it. Unarchiving a task whose epic is " +
        "archived unarchives the epic too (as does reopening it with move_task).",
    ),
  autoReview: z
    .boolean()
    .nullable()
    .optional()
    .describe("Turn local review on or off for this task; null follows the board's setting."),
  reviewModel: reviewModelField
    .nullable()
    .optional()
    .describe(
      "Which model reviews this task when local review runs: a tier (light, standard, deep), a custom model's " +
        "id, or provider:model; null follows the project's, then the board's setting. Ask the user first; " +
        "never set it on your own.",
    ),
  prReviewers: prReviewersField.nullable().optional(),
  operationModels: operationModelsField.nullable().optional(),
  labels: labelsField.optional().describe("Replaces the whole label list; [] clears it."),
  suggestedModel: suggestedModelField.nullable().optional().describe("null clears it."),
  sail: sailField.optional(),
  checkWithUser: checkWithUserField.optional(),
  autoMerge: autoMergeField.optional(),
  priority: priorityField.optional(),
  targetBranch: targetBranchField
    .nullable()
    .optional()
    .describe(`${targetBranchField.description} null follows the epic, then the project.`),
  manual: manualField.optional(),
  machine: machineField
    .nullable()
    .optional()
    .describe(
      `${machineField.description} null follows the epic's choice, then the project's default. Only until the task starts.`,
    ),
  machines: machinesField.optional(),
  exceptMachines: exceptMachinesField.optional(),
  dueDate: dueDateField.nullable().optional(),
  epic: epicField.nullable().optional().describe('The epic to put it in ("#12"); null takes it out.'),
  addBlockedBy: blockedByField.optional().describe("Tasks to add as blockers of this one."),
  removeBlockedBy: blockedByField.optional().describe("Blockers to remove; one that isn't a blocker is ignored."),
  delivery: deliveryField.optional().describe(`Epics only. ${deliveryField.description}`),
  deliveryBranch: deliveryBranchField.optional(),
  actor: actorField,
};

/** What a task is made or changed with, as the CLI takes it: of `tasks add`, `create` and `edit` alike. */
const taskFlags = {
  description: { short: "d", value: "text", file: "description-file", about: "What and why, in Markdown." },
  epic: { value: "task", about: "The epic it belongs to." },
  labels: { name: "label", short: "l", value: "label", about: "A label, such as `ui`, `backend` or `bug`." },
  sail: { about: "Whether Sail may start it by itself once it is planned and approved." },
  checkWithUser: {
    name: "check",
    about: "When it checks with you: before its pull request merges, with a mockup first, or never.",
  },
  autoMerge: { hidden: true },
  priority: { about: "Put it in the lane above every project. Sail starts it first." },
  targetBranch: { value: "branch", about: "The branch its work starts from and its pull request goes into." },
  manual: { about: "It is a person's to do, not code. It needs no plan, and agents leave it alone." },
  machine: { short: "m", value: "name", about: "The machine it runs on, or `any` for whichever has room." },
  machines: { name: "one-of", value: "machine", about: "One of the machines the board may pick from." },
  exceptMachines: { name: "not-on", value: "machine", about: "A machine the board may not pick." },
  actor: { hidden: true },
} as const satisfies Record<string, CommandFlag>;

/** Of those that make a task. */
const flags = {
  ...taskFlags,
  general: { about: "File it in the General project, for work that belongs to no repository." },
  links: { name: "link", value: "link", about: "A ticket's key, a pull request or another address to link." },
  t3Thread: { hidden: true },
} as const satisfies Record<string, CommandFlag>;

export const planFlags = {
  phases: { value: "json", about: "The plan as JSON: phases, each with a title and steps." },
  markdown: {
    name: "plan",
    value: "text",
    file: "file",
    about: "The plan in Markdown: `## Phase` headings with `- [ ] step` items under them.",
  },
  context: { value: "text", file: "context-file", about: "What is above the plan: the approach and what was decided." },
  suggestedModel: { hidden: true },
  tier: { about: "The model tier the work needs." },
  tierReason: { value: "text", about: "Why that tier, in a sentence." },
} as const satisfies Record<string, CommandFlag>;

export const TASK_CHANGING_COMMANDS = [
  command({
    name: "tasks add",
    group: "tasks",
    summary: "Add a task to the backlog",
    details:
      "In a repository's folder, it goes to that repository's project. Name another with `--project`, or use `--general`.",
    keywords: ["new", "create", "idea", "todo", "log"],
    examples: [
      { run: 'tasks add "Fix the flaky sign-in test" --label bug', does: "Log a bug in this folder's project" },
      {
        run: 'tasks add "Write the guide" -d - --project Aboard',
        does: "Take the description from the standard input",
      },
    ],
    input: addInput({ onMachine: true }),
    positionals: ["title"],
    flags: {
      ...projectFlags,
      repository: { folder: true },
      ...flags,
      title: { about: "What is to be done, in a few words." },
      blockedBy: { value: "task", about: "A task that has to be done before it." },
      cameFrom: { hidden: true },
    },
    changes: true,
    board: "one",
    mcp: {
      name: "add_to_backlog",
      title: "Add a task to the backlog",
      description: ({ onMachine }) =>
        "Add a task to the Backlog column with one call: an idea, a known to-do, a ticket or GitHub issue " +
        "to pick up later, or anything the user asks you to log. Backlog tasks need no plan. Don't log a small or " +
        "related problem you find while writing a task's code (the same bug elsewhere, a broken test, a wrong doc): " +
        "fix it now, unless the plan gives a reason to leave it. Log one only when it is large, risky (a migration, " +
        "security, what Sail may do by itself) or about something else, after checking with list_tasks that no task " +
        "covers it (add_note on that one instead), then carry on. " +
        "Pass workspacePath (your cwd; a git worktree counts as its main repo). If the board " +
        "doesn't know the repo yet it creates a project for it, and the result starts by saying so. For work that belongs to no code project (a " +
        "document to update, something to review), pass general: true instead: it files the task in the General " +
        "project. Pass the ticket key in links if there is one, " +
        "epic when it is part of a larger feature, blockedBy when other tasks must finish first" +
        (!onMachine ? ". " : ", and, if you are filing work you will do in T3 Code, your thread id in links. ") +
        "Set sail only if the user has said whether Sail may start it, checkWithUser " +
        "only if the user has said when the task checks with them, priority only if the user has asked for it, and machine " +
        "(or machines, exceptMachines) only if the user has named the machines it should run on. Pass " +
        "manual: true for a to-do a person does rather than code (agents and Sail leave it alone).",
      input: addInput,
      agents: true,
      apps: true,
    },
  }),
  command({
    name: "tasks create",
    group: "tasks",
    summary: "Create a task with its plan, ready to start",
    details:
      "It lands in Planned. In a repository's folder, it goes to that repository's project. To log something for later, use `tasks add`.",
    keywords: ["new", "add", "plan"],
    examples: [
      { run: 'tasks create "Dark mode" --file plan.md --tier standard', does: "Take the plan from a Markdown file" },
    ],
    input: { ...createInput({ onMachine: true }), ...tierInput },
    positionals: ["title"],
    flags: {
      ...projectFlags,
      repository: { folder: true },
      ...flags,
      ...planFlags,
      title: { about: "What is to be done, in a few words." },
      blockedBy: { value: "task", about: "A task that has to be done before it." },
      cameFrom: { hidden: true },
    },
    changes: true,
    board: "one",
    mcp: {
      name: "create_task",
      title: "Create a planned task",
      description: ({ onMachine }) =>
        "Create a task you are about to work on, with its plan, in one call. Lands in Planned. A plan is required: " +
        "either structured `phases` or a `markdown` checklist. A good plan has 1-4 phases, each with 3-8 concrete, " +
        "verifiable steps ('Add links table migration', not 'Do backend'). Optionally attach links (PR URLs, ticket " +
        "keys, URLs; link the ticket now, not at PR time)" +
        (!onMachine
          ? ". "
          : " and, when running inside T3 Code, your thread id, so the user can jump back to your thread. ") +
        "Tag it with labels for the kind of work (ui, backend, ...) and set " +
        "suggestedModel to the tier its implementation needs, epic when it is part of a larger feature, and " +
        "blockedBy when other tasks must be Done first. For work that belongs to no code project, pass general: true " +
        "instead of workspacePath. When the result asks about the Sail flag, ask the user " +
        "before setting sail; set checkWithUser and priority only if the user has asked for them, and machine (or machines, exceptMachines) only " +
        "if they have named the ones it should run on (ask when the result says the task has none). A manual task (manual: true, a " +
        "to-do for a person rather than code) needs no plan. " +
        "For something you are not doing now, use add_to_backlog instead.",
      input: createInput,
      agents: true,
      apps: true,
    },
  }),
  command({
    name: "tasks edit",
    group: "tasks",
    summary: "Change a task: its text, labels, epic, machine and how it is delivered",
    details:
      "What you leave out stays as it is. `none` clears what can be empty, such as `--epic none`. `plan edit` changes its steps, and `tasks move` its status.",
    keywords: ["update", "rename", "archive", "label", "priority", "due", "sail"],
    examples: [
      { run: "tasks edit 42 --label ui --label bug", does: "Give it these two labels, in place of those it has" },
      { run: "tasks edit 42 --label none --tier none", does: "Take its labels and its suggested model away" },
      { run: "tasks edit 42 --due 2027-01-15 --priority", does: "Give it a due date, and put it first" },
      { run: "tasks edit 42 --priority=false", does: "Take it out of the priority lane" },
    ],
    input: {
      ...updateInput,
      ...tierInput,
      // A terminal has no empty list to give, nor the null that `suggestedModel` takes.
      labels: labelsField.nullable().optional(),
      tier: tierInput.tier.unwrap().nullable().optional(),
    },
    positionals: ["task"],
    flags: {
      ...taskFlags,
      task: { about: typedTask },
      title: { value: "text", about: "A new title." },
      description: { ...taskFlags.description, about: "A new description, in Markdown." },
      planContext: {
        name: "context",
        value: "text",
        file: "context-file",
        about: "What is above the plan, in place of what is there.",
      },
      moveToProjectId: {
        name: "project",
        value: "project",
        about: "Move it to this project of the board, by its name, repository or id.",
      },
      moveToWorkspacePath: { hidden: true },
      moveToRepository: { hidden: true },
      archived: { about: "Archive it. `--archived=false` brings it back." },
      autoReview: {
        about: "It gets a local review, or with `--auto-review=false` it doesn't. `none` follows the board.",
      },
      reviewModel: {
        value: "model",
        about: "What reviews it: a tier, one of your own models, or `provider:model`. `none` follows the project.",
      },
      prReviewers: {
        value: "json",
        about: "How many reviewers its pull requests get, or a list of models. `none` follows Review PRs.",
      },
      operationModels: {
        value: "json",
        about: 'The models Sail works on it with, such as `{"taskRun":"deep"}`. `none` clears them.',
      },
      suggestedModel: { hidden: true },
      tier: { about: `${planFlags.tier.about} \`none\` clears it.` },
      tierReason: planFlags.tierReason,
      labels: {
        ...taskFlags.labels,
        about: "A label. Those given take the place of those it has, and `none` clears them.",
      },
      epic: { value: "task", about: "The epic to put it in. `none` takes it out of its epic." },
      targetBranch: {
        value: "branch",
        about: `${taskFlags.targetBranch.about} \`none\` follows its epic, then the project.`,
      },
      machine: {
        ...taskFlags.machine,
        about: `${taskFlags.machine.about} \`none\` follows its epic, then the project.`,
      },
      dueDate: { name: "due", value: "date", about: "The day it is due, as 2027-01-15. `none` clears it." },
      addBlockedBy: { name: "blocked-by", value: "task", about: "A task that has to be done before it." },
      removeBlockedBy: { name: "not-blocked-by", value: "task", about: "A task it needn't wait for any more." },
      delivery: {
        about: "For an epic: whether its tasks go to main one by one, or through a branch of the epic's own.",
      },
      deliveryBranch: {
        value: "branch",
        about: "For an epic with a branch of its own: one that exists, to use instead of a new one.",
      },
    },
    changes: true,
    board: "task",
    mcp: {
      name: "update_task",
      title: "Update task fields",
      description: () =>
        "Edit a task's title, description, plan context, labels, suggested model, reviewer model, Sail flag, when it checks with the user, target branch, due date, manual flag, the machine it runs on, or archive/unarchive it. " +
        "The Sail flag lets the board start the task by itself, and checkWithUser says whether its PR may merge without " +
        "the user and whether they pick from a mockup first, so set either only after the user has said so, dueDate (YYYY-MM-DD, null clears it) only when the user gives a date, and machine, machines or exceptMachines only when the user names them. To move the task to a different " +
        "project pass moveToProjectId, moveToWorkspacePath or moveToRepository (the target project must already exist); that takes " +
        "it out of its epic unless you also pass an epic there. Pass epic to put the task in an epic (or move it " +
        "to another), or epic: null to take it out. Pass addBlockedBy / removeBlockedBy to set or clear the tasks " +
        "that must be Done before this one (it is blocked while any blocker isn't Done). On an epic, delivery sets how " +
        "its tasks are delivered; set it only once the user has chosen. " +
        "For plan steps use set_plan/update_plan/add_steps/update_step; for status use move_task.",
      input: () => updateInput,
      agents: true,
      apps: true,
    },
  }),
  command({
    name: "tasks move",
    group: "tasks",
    summary: "Move a task to another status",
    keywords: ["status", "start", "review", "done", "reopen"],
    examples: [{ run: "tasks move 42 done", does: "It is finished" }],
    input: {
      task: taskField,
      status: TaskStatusInput,
      beforeTask: z.string().optional().describe("Place before this task (same project and status)."),
      afterTask: z.string().optional().describe("Place after this task (same project and status)."),
      actor: actorField,
    },
    positionals: ["task", "status"],
    flags: {
      task: { about: typedTask },
      beforeTask: { name: "before", value: "task", about: "Put it above this one in the column." },
      afterTask: { name: "after", value: "task", about: "Put it below this one in the column." },
      actor: { hidden: true },
    },
    changes: true,
    board: "task",
    mcp: {
      name: "move_task",
      title: "Move task to a status",
      description: ({ onMachine }) =>
        "Change a task's status: backlog -> planned -> in_progress -> review -> done (any direction is allowed). " +
        "Move to in_progress when you start implementing" +
        (!onMachine ? "" : " (the result says how to link your own session or thread)") +
        ", to review when the work is done, and to done " +
        "when merged or verified. Mark every plan step done (or skipped) before moving on to review or done; the result lists any still open. Leaving Backlog requires a plan, except for a manual task; if you get PLAN_REQUIRED, call set_plan first. " +
        (!onMachine
          ? ""
          : "Moving a task no machine holds to in_progress or review puts it on the machine you call from; one the user set to run on another machine is refused. ") +
        "With auto-review on, moving to review opens a local review round and the result tells you how to run " +
        "the review loop; finish it before opening the PR (a PR opened earlier is reviewed on GitHub too), then always open the PR and link it, even if findings are still open at the round limit (list them in the PR description), or push to the PR already linked. Otherwise link the PR before moving to review. " +
        "Moving a task out of Done reopens it: an archived one is unarchived, and pull requests merged before then don't " +
        "finish it again, only one merged later does. " +
        "beforeTask/afterTask optionally position it within the column. An epic's status follows its tasks, so it " +
        "isn't moved, with two exceptions. An integration epic stays in Review once its tasks are done, until its PR " +
        "from its branch merges into the default branch; when it merged some other way, move_task(epic, done) marks " +
        "it merged. Do that only when the user says the branch merged, never on your own. And moving an epic closed " +
        "with close_task out of Done (to any status) reopens it: its status follows its tasks again.",
      hints: {
        PLAN_REQUIRED:
          "Fix: call set_plan for this task (phases with concrete steps, or a markdown checklist), then retry move_task. " +
          "Only Backlog tasks may exist without a plan. If the work was already delivered by another task, is a duplicate, or " +
          "won't be done, use close_task instead; it needs no plan.",
      },
      agents: true,
      apps: true,
    },
  }),
  command({
    name: "tasks close",
    group: "tasks",
    summary: "Close a task that was done elsewhere, is a duplicate, or won't be done",
    details: "It moves to Done without a plan. Closing an epic closes its open tasks with it, as won't do.",
    keywords: ["duplicate", "cancel", "drop", "won't do"],
    examples: [{ run: "tasks close 42 duplicate --by 17", does: "Task #17 covers it" }],
    input: {
      task: taskField,
      resolution: TaskResolution,
      byTask: z.string().optional().describe('The task that delivered or duplicates this one: "#42", "42" or uuid.'),
      actor: actorField,
    },
    positionals: ["task", "resolution"],
    flags: {
      task: { about: typedTask },
      byTask: { name: "by", value: "task", about: "The task that did it, or that it duplicates." },
      actor: { hidden: true },
    },
    changes: true,
    board: "task",
    mcp: {
      name: "close_task",
      title: "Close a task as done elsewhere, duplicate or won't do",
      description: () =>
        "Close a task without doing it here: resolution 'completed' when another task already delivered it, " +
        "'duplicate' when another task covers the same thing, 'wont_do' when it is no longer wanted. Moves it to " +
        "Done with no plan needed and records the link, so the other task shows it also resolved this one. Prefer " +
        "this to archiving. completed/duplicate need byTask; wont_do must not have one. Moving the task out of " +
        "Done later reopens it and clears the resolution. An epic can be closed too (not against one of its own " +
        "tasks): its open tasks are closed with it as wont_do, its done ones are left as they are, and it stays in " +
        "Done until one of its tasks is open again (reopened or added), which reopens it. Closing an integration " +
        "epic leaves its branch unmerged. Ask the user before closing an epic that still has open tasks.",
      agents: true,
      apps: true,
    },
  }),
  command({
    name: "tasks note",
    group: "tasks",
    summary: "Add a note to a task's Logbook",
    keywords: ["comment", "handover"],
    examples: [{ run: "tasks note 42 --file handover.md", does: "Take the note from a file" }],
    input: { task: taskField, text: z.string().min(1).describe("Markdown note."), actor: actorField },
    positionals: ["task", "text"],
    flags: {
      task: { about: typedTask },
      text: { value: "text", file: "file", about: "The note, in Markdown." },
      actor: { hidden: true },
    },
    changes: true,
    board: "task",
    mcp: {
      name: "add_note",
      title: "Add a progress/handover note",
      description: () =>
        "Append a free-form note to the task's Logbook. Use it at the end of a session as a handover: what " +
        "you did, what's left, gotchas, and the exact next action, so the next agent (or you, later) can resume " +
        "from get_task. Also good for decisions and discoveries worth keeping.",
      agents: true,
      apps: true,
    },
  }),
  command({
    name: "tasks attention",
    group: "tasks",
    summary: "Ask for a look at a task: flag it under Needs attention, or take the flag off",
    keywords: ["flag", "notify", "ask", "blocked"],
    examples: [{ run: "tasks attention 42 --clear", does: "Take the flag off" }],
    input: {
      task: taskField,
      message: z
        .string()
        .min(1)
        .max(500)
        .optional()
        .describe("What the user should look at and what you need from them. Required unless clear is true."),
      clear: z
        .boolean()
        .optional()
        .describe("True takes the standing request off the task instead of making one. Don't pass a message."),
      actor: actorField,
    },
    positionals: ["task", "message"],
    flags: {
      task: { about: typedTask },
      message: { value: "text", about: "What to look at, and what is needed." },
      clear: { about: "Take the flag off instead." },
      actor: { hidden: true },
    },
    changes: true,
    board: "task",
    mcp: {
      name: "request_attention",
      title: "Ask the user to look at a task",
      description: () =>
        "Flag a task for the user: it shows under Needs attention on the board and sends them a notification (inbox, " +
        "desktop pop-up, badge). Use it when you can't go on without them or they should look at something: you " +
        "are blocked, unsure, found a problem, or have work ready for them to review or approve. Say exactly what " +
        'to look at and what you need from them, in a sentence or two; "needs review" alone is not enough. It ' +
        "is not for progress updates (use add_note) and not a replacement for a step you can mark blocked with a " +
        "note. A new request replaces the one standing. The user dismisses it from the task; if the problem goes " +
        "away or the user has answered, remove it with clear: true. Do not use it unless there is something for " +
        "the user to act on, because every call interrupts them. On a Mockup first task at the user's pick, put the " +
        "mockup's full address in the message: the board adds it to the task's links, and refuses the request while " +
        "the task has no mockup there.",
      agents: true,
      apps: false,
    },
  }),
] as const;

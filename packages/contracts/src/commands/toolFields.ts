import { z } from "zod";
import { CameFrom } from "../access/approvals.ts";
import { CheckWithUser } from "../checkWithUser.ts";
import { PLAN_DEPTHS } from "../planDepth.ts";
import { MODEL_TIERS, ModelTier, SUGGESTED_MODEL_REASON_MAX } from "../providers/modelTiers.ts";
import { MAX_PR_REVIEWERS } from "../reviews/prReview.ts";
import { DueDate, TargetBranchName } from "../schemas.ts";
import { selfLinkLookups } from "../selfLink.ts";

// The arguments that several tools take, with the text an agent reads for each. Help has its own (`flags`), since these
// name tools and say what an agent may decide.

export const projectFields = {
  projectId: z
    .string()
    .optional()
    .describe("Project id. Usually omit it and pass workspacePath or repository, as the server's instructions say."),
  workspacePath: z
    .string()
    .optional()
    .describe(
      "Absolute path of the repo/workspace you are working in (your cwd). Identifies the project when you call through " +
        "the runner on your machine. A path inside a git worktree finds the main checkout's project. Cortex itself reads " +
        "no folders and refuses it alone: pass repository there.",
    ),
  repository: z
    .string()
    .optional()
    .describe(
      "The project's repository: its git remote (git remote get-url origin) or host/owner/repo. Identifies the " +
        "project when you call Cortex directly, which reads no folders; there a folder with no git remote is named by " +
        "workspacePath through the runner on the machine it is on, or by projectId. Through a runner, workspacePath is " +
        "enough: the runner reads the folder's remote for you.",
    ),
};

export const generalField = z
  .boolean()
  .optional()
  .describe(
    "File the task in the General project instead: for work that belongs to no code project (a document to " +
      "update, something to review). Use it instead of workspacePath, repository and projectId, never with them.",
  );

export const epicField = z
  .string()
  .min(1)
  .describe('The epic this task belongs to: "#12", "12" or its uuid. It must be in the same project.');

export const blockedByField = z
  .array(z.string().min(1))
  .describe(
    'Tasks that must be Done before this one is ready: "#42", "42" or uuids. They may be in other ' +
      "projects; a relation that would make a cycle is refused.",
  );

export const labelsField = z
  .array(z.string().min(1))
  .describe(
    'Short type labels such as "ui", "backend", "server", "docs", "bug" or "tech-debt". Lowercased and deduped; ' +
      "reuse labels already on the board (board_overview lists them) rather than inventing near-duplicates.",
  );

export const suggestedModelField = z
  .object({
    tier: ModelTier.describe(MODEL_TIERS.map((t) => `${t.value}: ${t.description}`).join(" ")),
    reason: z
      .string()
      .max(SUGGESTED_MODEL_REASON_MAX)
      .optional()
      .describe("One short sentence on why, e.g. 'Mechanical rename across 3 files'."),
  })
  .describe(
    "The model tier you suggest for implementing this task, judged by its complexity and risk. The user maps each " +
      "tier to a model, so the session that picks the task up starts on (or is reminded to switch to) that model.",
  );

export const sailField = z
  .enum(["default", "on", "off"])
  .describe(
    "Whether Sail may start this task by itself once it is planned. on: flag it. default and off: it is never " +
      "started automatically. Set it only when the user has said so; ask first, never on your own. Flagging approves " +
      'nothing: a task that says "Approval: needed" then waits in one list with the others, at the top of Needs ' +
      "attention on the board, and starts once the user has said yes, there or to their connector. Flag every task they " +
      "named, then tell them to look there, or record their yes with approve_task if you have that tool. You can't change Sail's own settings.",
  );

export const autoMergeField = z
  .enum(["default", "on", "off"])
  .describe(
    "The older form of checkWithUser: pass that instead. on is never; default and off let it merge only when the user does.",
  );

export const checkWithUserField = CheckWithUser.describe(
  "When the task checks with the user. never: its pull request may be merged into its target branch without them once it " +
    "is reviewed and green, by merge_task_pr or by Sail's Merge ready PRs (which merges into the default branch only where " +
    "the user has also switched on its Into main). before_merge, the default: the user looks at the pull request and " +
    "merges it. mockup_first: the agent makes a mockup, stops until the user picks a version, then builds it in the same " +
    "session, and the user merges it. Whatever it says, a task whose epic has its own branch merges into that without the user, so " +
    'there only mockup_first changes anything. never signs off what PR reviewers have asked the user to settle so far ("Needs a person: …") only when the user sets it on the board or through the app they talk to: set by a coding agent, those still wait for them. The user changing it from never takes their sign-offs back. ' +
    "Not for an epic or a manual task. Set it only when the user has said so; ask first, never on your own.",
);

export const targetBranchField = TargetBranchName.describe(
  "The branch the task starts from and its pull request goes into, when that isn't where its epic or its project already " +
    "sends it (get_task's Delivery or Target line says where that is; without one it is the repository's default branch). It must exist on the git host: the board makes none for a task. Set it when " +
    "the user names one, or while planning when the work belongs on a branch that already exists; it isn't for the task's own new " +
    "branch, nor for another open task's (use blockedBy). Once the task has started only the user can change it, on the board.",
);

export const deliveryBranchField = TargetBranchName.describe(
  "With delivery integration: a branch that already exists to deliver the epic through, instead of one the board " +
    "makes. The tasks start from it and go into it. The board uses it as it is and never deletes it. Not the default branch. Set it only when the user has named it.",
);

export const dueDateField = DueDate.describe(
  "The due date as YYYY-MM-DD, with no time or timezone. Set it only when the user gives you a date; never invent one. " +
    "Pass null on update_task to clear it.",
);

export const priorityField = z
  .boolean()
  .describe(
    "True marks the task as priority: it shows in a lane above every project on the board, and Sail starts it " +
      "before other planned tasks. False takes it out. Set it only when the user has asked for it; never on your own.",
  );

export const manualField = z
  .boolean()
  .describe(
    "True makes a manual task: a to-do for a person (a call to make, something to sign off), not code. It needs no " +
      "plan, and agents and Sail leave it alone: no hand-off, session or review, no Sail flag and no " +
      "checkWithUser. It can still block code tasks. False makes it a code task again.",
  );

export const deliveryField = z
  .enum(["main", "integration"])
  .describe(
    "How the epic's tasks are delivered. main: each task opens a pull request to its project's target branch, the " +
      "default branch unless the user set another, and the user merges it. integration: the board makes the branch epic/<number>-<slug> on origin, or uses the one deliveryBranch names; the tasks start from it " +
      "and open their pull requests against it, Sail merges each one there once it is reviewed and green, and " +
      "the user merges the epic's own pull request into the default branch; the epic stays in Review after its " +
      "tasks are done until that branch has merged. Either way a task with a targetBranch of its own goes there instead. Set it only after the user has chosen; " +
      "ask first, never on your own. Once one of its tasks has started only the user changes where they go, and " +
      "back to main isn't possible.",
  );

export const reviewModelField = z
  .string()
  .trim()
  .min(1)
  .describe(
    "The model that reviews this task's changes, for both the reviewer subagent and the board's own reviewer: a tier " +
      "(light, standard or deep, which the user maps to a model), the id of one of the user's custom models, or a " +
      'model on one provider as provider:model (e.g. "claude-code:claude-opus-5-5", "codex:gpt-5.5"). null follows ' +
      "the project's setting, then the board's. Set it only when the user has asked for it; never on your own.",
  );

export const prReviewersField = z
  .union([z.number().int().min(1).max(MAX_PR_REVIEWERS), z.array(reviewModelField).min(1).max(MAX_PR_REVIEWERS)])
  .describe(
    "How many independent reviewers Sail's Review PRs runs on this task's pull requests: a number takes that " +
      "many of the reviewers the user set up for Review PRs, in their order; a list of models (each a tier, a custom " +
      "model's id, or provider:model) runs exactly those. Each reviewer posts its own review, and fixes wait for all " +
      "of them. null follows Review PRs' own setting. Set it only when the user has asked for it; never on your own.",
  );

const operationModelArg = (what: string) =>
  reviewModelField.nullable().optional().describe(`${what} null follows the automation's, then the board's setting.`);

export const operationModelsField = z
  // Strict, so a misspelt or unsupported operation is refused rather than quietly dropped.
  .strictObject({
    taskRun: operationModelArg("Start planned tasks: the run that implements the task."),
    prFix: operationModelArg("Fix PRs: runs that address review feedback and failing CI on its pull request."),
    customTask: operationModelArg("The user's own automations that act on this task."),
  })
  .describe(
    "The model Sail runs this task's work on, per operation: each a tier (light, standard or deep), the id of " +
      "one of the user's custom models, or provider:model. Operations left out stay as they are; null for the whole " +
      "field clears them all. A provider:model always runs headless on that provider's CLI, never in T3 Code; a tier " +
      "or custom model runs where the automation's runner says. Setting one replaces a T3 Code pick made in the task " +
      "panel. Set it only when the user has asked for it; never on your own.",
  );

export const t3ThreadField = z
  .object({
    environmentId: z.string().min(1).describe("From the T3 tool t3_environment_read."),
    threadId: z
      .string()
      .min(1)
      .describe(`The thread's id, from ${selfLinkLookups("t3-code")}.`),
  })
  .describe(
    "The T3 Code thread doing this work, so the user can jump back to it from the board. Simpler: pass the bare thread " +
      "id, which needs no environmentId and which the board checks.",
  );

/** `t3ThreadField` for an agent calling Cortex itself, which can't tell its thread or look up a bare id: another thread. */
export const t3ThreadFieldOnCortex = z
  .object({
    environmentId: z.string().min(1).describe("The T3 Code environment the thread is in."),
    threadId: z.string().min(1).describe("The thread's id."),
  })
  .describe(
    "A T3 Code thread to link, by its environment and id. Not your own: this server can't tell which is yours.",
  );

const planPhasesField = z
  .array(
    z.object({
      id: z.string().optional().describe("Existing phase id (from get_task) to keep it."),
      title: z.string().min(1),
      steps: z.array(
        z.object({
          id: z.string().optional().describe("Existing step id (from get_task) to keep its status/notes."),
          title: z.string().min(1).describe("Concrete, verifiable action, e.g. 'Add migration for links table'."),
          notes: z.string().optional(),
          status: z.enum(["todo", "in_progress", "done", "blocked", "skipped"]).optional(),
        }),
      ),
    }),
  )
  .describe("Ordered phases, each with 3-8 concrete, verifiable steps.");

/** Added to the description and plan context fields, the long texts the task window shows (skill: Writing descriptions). */
export const RICH_MARKDOWN_HINT =
  "Headings, tables and > [!NOTE] alerts render; use them where the text is long enough to need them.";

export const planInputFields = {
  phases: planPhasesField.optional(),
  markdown: z
    .string()
    .optional()
    .describe(
      "Alternative to phases: a markdown plan. '## Heading' = phase, '- [ ] item' = step ([x] done, [~] in progress, [!] blocked, [-] skipped); nested lines become step notes.",
    ),
  context: z
    .string()
    .optional()
    .describe(`Markdown: approach, key decisions, constraints. Shown above the plan. ${RICH_MARKDOWN_HINT}`),
  suggestedModel: suggestedModelField.optional(),
};

/** How deep a planning prompt goes, on the two tools that give one. */
export const planDepthField = z
  .enum(PLAN_DEPTHS)
  .optional()
  .describe(
    "For mode plan, which it implies: with_user (default) asks the user and agrees the plan with them; quick has the " +
      "agent decide what it can by itself, save the plan and stop, asking only what is really the user's to decide. Pass quick only when the user wants that.",
  );

export const machineField = z
  .string()
  .trim()
  .min(1)
  .describe(
    "The connected machine the task runs on, by its name or id (list_machines lists them). Set it only when the user " +
      "has named the machine; ask when it matters and they haven't, and never pick one yourself. Left out, the " +
      "project's default applies. It only says where the task will run: the task moves there when it starts. " +
      '"any" lets the board pick a ready machine with room as the task starts; pass it too only when the user has ' +
      "said so. For several, pass machines or exceptMachines instead. On an epic it is where the epic's tasks run " +
      "unless a task names its own.",
  );

export const machineNames = z.array(z.string().trim().min(1)).min(1).max(50);

export const machinesField = machineNames.describe(
  'Several machines the task may run on, by name or id (["engine", "bridge"]): the board picks a ready one of them ' +
    "with room as the task starts, and no other. Set it only when the user named these machines. Pass one of machine, " +
    "machines and exceptMachines.",
);

export const exceptMachinesField = machineNames.describe(
  'Any machine but these, by name or id (["shuttle"]): the board picks among the others as the task starts, one ' +
    "connected later included. Set it only when the user named the machines to leave out.",
);

export const versionField = z
  .string()
  .min(1)
  .max(100)
  .describe("The version on get_task's Approval line, as it was when you told the user what the task is.");

export const linksField = z
  .array(z.string().min(1))
  .optional()
  .describe(
    "Ticket keys, PR URLs, URLs or a bare T3 thread id to attach. Ticket keys in the title may be linked automatically; unlink removes a wrong one.",
  );

/** `linksField` for an agent calling Cortex itself, which can't look up a bare T3 thread id or tell which is yours. */
export const linksFieldOnCortex = z
  .array(z.string().min(1))
  .optional()
  .describe(
    "Ticket keys, PR URLs or URLs to attach. Not your own thread or session: this server can't tell which is yours. Ticket keys in the title may be linked automatically; unlink removes a wrong one.",
  );

/** The fields of a shared automation file, as an agent is told them: in the tools that take one, and in the CLI's help. */
export const AUTOMATION_FIELDS =
  "Fields: name (up to 80 " +
  "characters); description (what it does, for the user); trigger, one of {kind: 'status_change', to, " +
  "from?} (statuses backlog|planned|in_progress|review|done), {kind: 'pr_event', event: " +
  "linked|new_head|checks_failing|conflict|merged}, {kind: 'stale', status, hours}, {kind: " +
  "'blocker_finished'} or {kind: 'schedule', schedule: {kind: 'weekly', days: [0-6, 0 is Sunday], time: " +
  "'HH:MM'} | {kind: 'hourly', everyHours} | {kind: 'minutes', everyMinutes (5-1440)}}; filters: {labels, " +
  "epicTasks?: false to skip tasks in epics} (not for a schedule; where it runs, projects and epics, is " +
  "the user's to pick, so never name them; a change with replaces keeps the automation's own epicTasks); action, one of {kind: 'agent', prompt, skill?, model?: {tier: light|standard|deep} " +
  "(omit it to inherit the automation's Model setting, then the task's), " +
  "onPrBranch?, allowedTools?: ['mcp__server__tool'], check?: {language, body, timeoutSeconds?}, " +
  "untrustedItems?}, {kind: 'shell', command, timeoutSeconds?} or {kind: 'script', language: " +
  "python|node|powershell|sh, body, timeoutSeconds?}; inputs: [{name, label, type: text|number|boolean, " +
  "default}] for values the user picks; slots: [{name, label, description}] for tools the agent needs from " +
  "the user's own MCP servers (agent only; never name a server in the prompt; it runs on the provider " +
  "that has the server, so never set mcpProvider). A prompt reads " +
  "{{task.title}}, {{task.number}}, {{task.id}}, {{task.status}}, {{pr.url}}, {{project.name}}, " +
  "{{project.path}}, {{project.repo_url}}, {{automation.name}} and {{inputs.<name>}}; " +
  "a command or script reads them as environment variables " +
  "or JSON on stdin, never as {{...}}.";

/** What an automation is written as, for the tools that take one. */
export const automationField = z
  .record(z.string(), z.unknown())
  .describe(`The automation as a shared automation file (format and version are filled in). ${AUTOMATION_FIELDS}`);

/** `cameFrom` on the tools that create a task. */
export const cameFromField = CameFrom.optional().describe(
  'Pass "email" when you made the task from an email. The board keeps it with the task\'s origin, so the user hears ' +
    "where it came from when they are asked to approve it.",
);

/** `suggestedModel` in two flags, which only the CLI takes. */
export const tierInput = {
  tier: ModelTier.optional().describe("The model tier the work needs."),
  tierReason: z.string().max(SUGGESTED_MODEL_REASON_MAX).optional().describe("Why that tier, in a sentence."),
};

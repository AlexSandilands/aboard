import { taskLabel } from "./taskNumbers.ts";
import { z } from "zod";
import { BRAND } from "./brand.ts";
import { onBoardServer, RUN_MCP_NAME, withBoardServerName } from "./access/connectors.ts";
import { checkPlanLine, type CheckFields } from "./checkWithUser.ts";
import { QUICK_PLAN_RULES, type PlanDepth } from "./planDepth.ts";
import { startedSessionLine, type AgentHarness } from "./providers/agentSessions.ts";
import type { PlanSkillRef } from "./reviews/reviews.ts";
import type { Project, TaskSummary } from "./schemas.ts";
import { SELF_LINK_RULES, sessionLinkLine, t3ThreadLinkLine } from "./selfLink.ts";

/**
 * Body of the board's built-in planning skill. `skills/aboard-plan/SKILL.md` ships the same text with
 * frontmatter (`pnpm check` keeps them identical); it lives here so the bundled server can hand it to agents
 * without reading files from the repo.
 */
export const BUILTIN_PLAN_SKILL_BODY = `# Planning tasks

You are planning tasks from the user's task board with them, before any code is written. Each task leaves
with a plan the user agreed to: phases of concrete steps, the key decisions, a suggested model tier and
labels. Don't implement anything.

## For each task

1. **Read it.** \`get_task\` for the description, links, images and any notes. Open pasted images.
2. **Research.** Explore the code the task touches: where the change goes, what already exists that it can
   reuse, the project's conventions (AGENTS.md, CLAUDE.md, docs) and what could make it harder than it looks.
3. **Find the questions.** List what you can't settle from the code: scope, behaviour the user has to choose,
   trade-offs between approaches. Recommend an answer for each. Skip questions with an obvious default; say
   which default you took instead.
4. **Draft the plan.** Phases of 3-8 concrete, verifiable steps each ("Add links table migration", not
   "Backend"), testing as its own steps. Put the approach, key decisions and the files involved in the plan
   context. Pick the suggested model tier (light, standard or deep) with a one-line reason, and 1-3 labels,
   preferring ones the board already uses (\`board_overview\` lists them). Note any task it depends on.
   A step only the user can do (open a desktop app window, install or sign in to a tool, try something by
   hand) stops an unattended Sail run when it reaches it: settle it while planning if you can, otherwise
   put it last, after the PR step, as a check for the user. A Screen capture step isn't one; the agent takes
   it in a browser. A choice later steps build on (a UI direction from a mockup, say) can't go last: set the task
   to Mockup first (below), or, when the user is there and wants to settle it now, publish the mockup and get their
   pick while planning, and put the pick and the mockup link in the plan context.
   Don't limit a plan ("only change X") out of habit: the implementing agent fixes small, related problems as it
   goes. Limit it only when there is a reason, and write the reason next to the limit. Don't fix what you find
   while researching. A small or related problem goes in the plan as a step, unless it is large, risky (a migration,
   security, what Sail may do by itself) or about something else: log that with \`add_to_backlog\`, after checking
   with \`list_tasks\` that no task covers it already (\`add_note\` there instead).

## Quick plan

When the prompt or the user asks for a **quick plan**, plan by yourself: show no draft and wait for no
agreement, and ask only what is really the user's to decide (below). This part wins wherever another part of this skill says to ask, print first or get a yes. Read and research
as above, only as deep as the task needs, then:

- Take the sensible default for an open point, and list those choices in the plan context under **Decided without
  asking**.
- Stop and ask only when something is really the user's to decide: the task and the code don't settle it, no default is
  clearly sensible, and a wrong guess would cost real work or be hard to undo. Most tasks have no such question. Finish
  the research first. Then flag the task with \`request_attention(task, message)\`, but only if a fresh \`get_task\` shows no
  **Needs attention** line: a request replaces the one another agent left. Ask everything at once, each with the answer
  you recommend: with your question dialog if you have one, else as your last message. Don't save that task's plan or
  move it until they answer. Then, only if you flagged it and \`get_task\` still shows your message there,
  \`request_attention(task, clear: true)\`. Finish without asking them to agree to the plan. With several tasks, plan and save the others first, then ask about all that wait together. A
  subagent, which can't ask, reports the questions back instead.
- Size the plan to the task: one or two phases for a small one.
- Save it as under Saving: \`set_plan\` with the suggested tier, 1-3 labels when it has none, and Planned when it is in
  Backlog.
- Plan it by its **Check with the user** line as it stands. Don't set that, the Sail flag, priority or the machine, and
  don't ask about them.
- Don't close or split a task: suggest it in the last message.
- Once it is saved, end with one message: the plan and what you decided, then one line on which
  of the Sail flag, Check with me and the machine aren't set. If the Sail flag is already on, add that Sail may start
  the task once nothing holds it back.

## When it checks with the user

\`get_task\` says when the task stops for the user, on its **Check with the user** line. When it says they haven't
chosen, ask them with your other questions, and set the answer with
\`update_task(task, checkWithUser: "never" | "before_merge" | "mockup_first")\`, never on your own. Recommend Mockup
first when the look or the layout is still open. A task whose epic has its own branch goes into that without them,
so ask there only about a mockup. Plan each one as it is set:

- **Never:** its pull request may merge without them, so no step may wait for them. Settle every question now, and
  leave out checks by the user.
- **Before it merges:** they look at the pull request and merge it. A check only they can do goes last, after the PR
  step.
- **Mockup first:** the plan starts with a Mockup phase whose last step is "The user picks a version". Don't get the
  pick while planning. Outline the build in the plan context only: the agent adds its steps, the Screen capture
  step below among them, after the pick, in the same session. So the suggested tier is the one the build needs. The mockup gets no review or PR step.

## UI tasks need a screen capture step

When a task changes what the user sees (it touches components, styles or layout, or has the \`ui\` label), its
plan ends with a **Screen capture** step, placed before any review or PR step. Lint, typecheck and tests don't
show a menu opening in the wrong place or a warning running out of its popover; a screenshot does. Write the
states to capture into the step's notes: each menu or popover open, each warning or error shown, empty and
full lists, and a narrow (phone) width where the layout can change. The step says the implementing agent opens
the surface in a real browser, looks at every screenshot, fixes what is wrong before moving to Review, and
attaches the captures with
\`update_step(step, status: "done", images: [absolute paths], captions: [what each shows])\`, saved as JPEG or
WebP at a sensible width: the user checks the change from them, in the task's Screenshots section. A capture nobody looked at doesn't count. Skip the step for work with nothing to
see (a backend change, docs, a refactor).

## Simple and complex tasks

Sort the tasks first. A task is **simple** when its approach is obvious and it has no open questions (a copy
change, a one-file fix, a mechanical edit). Everything else is **complex**.

- Simple tasks go together: draft all of them, show them as one set, and let the user approve the set at once
  or pick out the ones to change.
- Complex tasks go one at a time: research, draft, ask, agree, save, then the next.

Tell the user the order before you start: the simple set first or last, then each complex task.

## Print, then ask

Some apps collapse everything but the last message of a turn once it ends, and question dialogs vanish once
answered. So the plan must never live only in a dialog or in the middle of a turn:

1. **Print the plan first**, in full, as its own message: what you found, then the draft plan (phases and
   steps, context, tier and labels). For a set of simple tasks, a table: task, the plan in a line, tier,
   labels.
2. **Only then ask**, with your harness's question dialog if it has one (AskUserQuestion in Claude Code), or as
   plain questions otherwise. Never open a dialog before the plan text is printed, and never put the plan
   only inside a dialog or its option previews.
3. **After saving, restate what was saved** as the last message of the turn: the final plan, or a compact
   table of it for a set, plus anything still open. Make every tool call before that message, and don't end
   on a short acknowledgement that pushes the plan out of view.

## Saving

Once the user agrees to a task's plan:

1. If the user said when the task checks with them, \`update_task(task, checkWithUser)\`. It comes before the plan, as
   what the board asks of a plan, and what Sail does with a flagged task in Planned, go by it.
2. \`set_plan(task, phases, context, suggestedModel: {tier, reason})\`.
3. If the task has no labels, apply the agreed ones with \`update_task(task, labels)\`.
4. Record dependencies on other tasks with \`update_task(task, addBlockedBy)\`.
   When the work belongs on a branch that exists already, such as \`develop\` or a release branch, set it with
   \`update_task(task, targetBranch)\`, not in the plan's text. Leave it alone where \`get_task\` already names that branch.
5. If it is in Backlog, \`move_task(task, "planned")\`. A task already in progress without a plan stays where it is.
6. If the result says the Sail flag isn't set, ask the user whether to flag the task (one question can
   cover a whole set), and set it with \`update_task(task, sail: "on" | "off")\` only once they answer.
   Never set it on your own.

Tasks the user wants to drop or merge into another: \`close_task\` with \`wont_do\` or \`duplicate\`, once they
say so. A task that turns out too large: suggest splitting it, and with the user's agreement add the parts
with \`add_to_backlog\` (or make an epic with \`create_epic\`).

## Finishing

End with a table of every task: its plan in a line, tier, labels, when it checks with the user, Sail flag and status, and anything
left undecided. Add an \`add_note\` to any task you couldn't finish planning, saying where it got to.
`;

type PlanTaskRef = Pick<TaskSummary, "id" | "number" | "title"> & CheckFields;

export interface PlanTasksPromptInput {
  project: Pick<Project, "id" | "title">;
  tasks: ReadonlyArray<PlanTaskRef>;
  skill: PlanSkillRef;
  /** Whether the agent plans them with the user (the default) or by itself. */
  depth?: PlanDepth | undefined;
  /** The skill's instructions when the board has it switched off (`offSkillText`): it is on no machine to be read. */
  skillText?: string | null;
  /** Board origin, e.g. `http://127.0.0.1:5317`. */
  boardUrl: string;
  /** What the agent calls the board's MCP server, RUN_MCP_NAME by default (docs/features/mcp.md#connector-names). */
  mcpName?: string;
  /**
   * What the board starts with the prompt, which it then links to every task itself: a T3 Code thread, or a session of
   * this CLI (one that picks its own session id is told to link itself). Absent for a prompt the user pastes.
   */
  startedIn?: "t3-code" | AgentHarness | undefined;
}

/** "#3, #4 and #7". */
export const taskNumberList = (tasks: ReadonlyArray<Pick<TaskSummary, "number" | "numberPrefix">>): string => {
  const refs = tasks.map((task) => taskLabel(task));
  return refs.length <= 1 ? (refs[0] ?? "") : `${refs.slice(0, -1).join(", ")} and ${refs.at(-1)}`;
};

/** The most task numbers a planning session's label lists; the rest are counted. */
const MAX_LABEL_TASKS = 10;

/** The label a planning session is linked under: "Planning #3, #4, #7", or "Planning #1, … #10 and 5 more". */
export const planningSessionLabel = (tasks: ReadonlyArray<Pick<TaskSummary, "number" | "numberPrefix">>): string => {
  const more = tasks.length - MAX_LABEL_TASKS;
  const named = tasks.slice(0, MAX_LABEL_TASKS).map((task) => taskLabel(task));
  return `Planning ${named.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
};

const planSkillLines = (skill: PlanSkillRef, text: string | null | undefined): string[] =>
  skill.source === "builtin" || text
    ? ["How to plan:", "", (text || BUILTIN_PLAN_SKILL_BODY).trim()]
    : [`How to plan: read the skill "${skill.name}" at ${skill.path} and follow it.`];

const THREAD_LINKED = "This thread is already linked to every task; don't link it again.";

/** How the session gets linked to every task: by the board, by itself, or, inside T3 Code, the thread by one and its CLI by the other. */
function planLinkLine(label: string, startedIn: PlanTasksPromptInput["startedIn"]): string {
  if (startedIn && startedIn !== "t3-code") return startedSessionLine(startedIn, label, "every task");
  const thread = startedIn ? THREAD_LINKED : t3ThreadLinkLine("to every task", true);
  return `${thread} ${sessionLinkLine({ label, everyTask: true, also: !!startedIn })} ${SELF_LINK_RULES}`;
}

/**
 * The bulk planning hand-off: an agent walks the user through writing a plan for each of several tasks, or writes them
 * by itself (`depth`). Copied from a lane's Plan tasks, or returned by get_handoff_prompt: the agent then links itself to
 * every task. Or sent with a session the board starts on a machine (`startedIn`).
 */
export function planTasksPrompt({
  project,
  tasks,
  skill,
  depth = "with_user",
  skillText,
  boardUrl,
  mcpName = RUN_MCP_NAME,
  startedIn,
}: PlanTasksPromptInput): string {
  const origin = boardUrl.replace(/\/+$/, "");
  const label = planningSessionLabel(tasks);
  const quick = depth === "quick";
  const many = tasks.length === 1 ? "a task" : `${tasks.length} tasks`;
  const where = `in the ${project.title} project on the ${BRAND.id} task board`;
  const read = `Read each with get_task ${onBoardServer(mcpName)}`;
  return [
    quick
      ? `Write ${tasks.length === 1 ? "a quick plan" : "quick plans"} for ${many} ${where}, by yourself.`
      : `Let's plan ${many} ${where} together.`,
    `Board: ${origin}/`,
    "",
    ...tasks.map((task) => {
      const check = checkPlanLine(task, depth);
      return `- ${taskLabel(task)} "${task.title}": get_task("${task.id}")${check ? `. ${check}` : ""}`;
    }),
    "",
    ...(quick
      ? [
          `${read}, look at the code it touches, then write and save a plan for each, one after the other. Don't implement anything.`,
          ...QUICK_PLAN_RULES.map((rule) => `- ${rule}`),
          ...(tasks.length > 1
            ? [
                "- If one task needs my answer, plan and save the others first, then ask about all that wait together. The message at the end covers every task, with a table of the plans.",
              ]
            : []),
        ]
      : [`${read}, then shape a plan for each with me and save it. Don't implement anything.`]),
    "",
    planLinkLine(label, startedIn),
    "",
    ...planSkillLines(skill, skillText),
  ].join("\n");
}

/**
 * A prompt written for a session the board was to start (`startedIn`), for the user to paste somewhere instead: the agent
 * links itself and has the board under `mcpName`. What the user changed in it stays.
 */
export function pastedPlanPrompt(
  prompt: string,
  {
    tasks,
    startedIn,
    mcpName,
  }: { tasks: readonly PlanTaskRef[]; startedIn: "t3-code" | AgentHarness; mcpName: string },
): string {
  const label = planningSessionLabel(tasks);
  const unlinked = prompt
    .replace(planLinkLine(label, startedIn), () => planLinkLine(label, undefined))
    // The user changed something after it on that line.
    .replace(THREAD_LINKED, () => t3ThreadLinkLine("to every task", true));
  return withBoardServerName(unlinked, mcpName);
}

/**
 * Why a task can't go into a bulk planning session, or null when it can: open tasks still in Backlog or without a
 * plan, never an epic (its tasks carry the plans).
 */
export function planTaskProblem(
  task: Pick<TaskSummary, "number" | "kind" | "archivedAt" | "status" | "progress"> &
    Partial<Pick<TaskSummary, "manual">>,
): string | null {
  if (task.kind === "epic") return `${taskLabel(task)} is an epic: plan its tasks instead`;
  if (task.manual) return `${taskLabel(task)} is a manual task, which needs no plan`;
  if (task.archivedAt) return `${taskLabel(task)} is archived`;
  if (task.status === "done") return `${taskLabel(task)} is done`;
  if (task.status !== "backlog" && task.progress.total > 0) return `${taskLabel(task)} already has a plan`;
  return null;
}

/** The most tasks one planning session takes. */
export const MAX_PLAN_TASKS = 50;

/** The tasks a bulk planning session is about: references (`#N` or ids) in one project, in the order given. */
export const PlanTaskIds = z.array(z.string().trim().min(1)).min(1).max(MAX_PLAN_TASKS);

import { taskLabel } from "../taskNumbers.ts";
import { BRAND } from "../brand.ts";
import { onBoardServer, RUN_MCP_NAME } from "../access/connectors.ts";
import { REVIEW_PR_STEP } from "./reviews.ts";
import type { TaskSummary } from "../schemas.ts";
import { taskTarget, type TargetFields } from "../delivery.ts";

/**
 * Body of the board's built-in review skill. `skills/aboard-review/SKILL.md` ships the same text with
 * frontmatter (a test keeps them identical); it lives here so the bundled server can hand it to agents
 * without reading files from the repo.
 */
export const BUILTIN_REVIEW_SKILL_BODY = `# Local review

You are an independent reviewer. You did not write this change, and you have fresh context: use it. Your
job is to find what would make a careful maintainer send the change back, before a pull request exists.

## What to read

1. The task: description, plan, plan context and step notes say what the change is meant to do.
2. The diff of the current branch against where it forked, plus uncommitted work: find the fork point with
   \`git merge-base HEAD <base>\`, then run \`git diff <that commit>\` and \`git status\`. \`<base>\` is the branch your
   instructions say the work goes into, as \`origin/<branch>\`; when they name none it is \`origin/HEAD\` (fall back to
   \`origin/main\` or \`main\`). Run them as separate commands; \`$(...)\` substitutions may need a permission you don't have.
3. Enough of the surrounding code to judge the change: callers, tests, and the project's own conventions
   (AGENTS.md, CLAUDE.md, CONTRIBUTING.md, linters' configs).
4. For a UI task (it changes what the user sees, or has the \`ui\` label): the screenshots the author attached.
   \`get_task\` lists the task's images under Images with their file paths; open every one and look at it. The
   author's captures are the ones written into the plan steps' notes (\`![name](attachment:id)\`); an image in
   the description is usually the bug report's own picture.

## What this round is for

**Round 1 is the only full review.** Go through every changed file to the end and report everything you find now, not
the first few problems: each one left for later costs the author another round.

**A later round checks the fixes and what changed since the last one.** Start with the earlier findings (see Earlier
rounds), then judge the changes made since as carefully as in round 1: they are new code. The task names the commit the
last round reviewed, and when: \`git diff <that commit>\` shows what changed since, and what was uncommitted then or came in
by merging the base branch shows up too. With no commit named, \`git log\` shows what was committed after that time. When
neither tells you, read the whole diff. If your instructions name another way to read only those changes, use that.

**A new problem in code an earlier round already covered is minor** (FYI, where your instructions have it), unless it is
serious and could happen in normal use, such as someone reading data they have no right to. Raise that at its real
severity, however late it is.

**In any round, report every case of a problem at once.** When you find one, look for the same problem in the rest of
the change before you finish, and list every place in one finding.

## What to look for, most important first

- **Correctness:** wrong behaviour, unhandled edge cases (empty, null, concurrent, error paths), broken
  invariants, off-by-one, races, state that can go stale.
- **Security and data:** injection, unchecked input at a trust boundary, secrets in code or logs, data loss,
  migrations that can't run on existing data.
- **Does it do the task?** Requirements from the description or plan that are missing or half done.
- **Acceptance criteria:** read the criteria (gates, checklists, "done when") in the task or issue, and judge each
  on the evidence: the diff, the checks, what the author says. A tick is a claim to check, not proof: a tick
  without evidence doesn't count, and an unticked criterion isn't met unless the change plainly meets it. One the
  change could meet and doesn't is **blocking**. One that asks for something to happen in review (open questions
  answered, a sign-off, a decision) is for a person to settle, not you: never waive it. Raise it as a **blocking**
  finding with no file, titled "Needs a person: " and what must be decided, listing each open question in its
  body, unless your instructions say another way to hand it over. A plan's steps are the author's progress, not
  criteria: a step still open (opening the PR, CI, merging) is not unmet in itself.
- **Tests:** changed behaviour with no test, tests that can't fail, tests that test the mock.
- **Screenshots (UI tasks):** the change should come with screenshots of the changed surface in each state it
  introduced (menus open, warnings showing, a narrow phone width where the layout can change). Raise a **major**
  finding when no plan step carries one, or when they don't cover the states the diff adds. Raise a finding for what you
  see in them: a menu away from its trigger, text running out of its container, clipped or overlapping
  elements, unreadable contrast, a broken narrow layout. Name the screenshot and what is wrong.
- **Fit:** duplicated helpers the codebase already has, code that ignores the project's conventions,
  needless complexity, misleading names or comments.

Don't report what tools already enforce (formatting, import order) or taste without a reason.

**A small, related fix the author mentions isn't a finding by itself.** Authors are told to fix these as they go (the
same bug elsewhere, a broken test, a wrong doc), so one mentioned in the pull request, a commit message, a plan step
or its notes, or a task note isn't scope creep. A bug in it is still a finding, and a change beyond the task that is
large, risky or unrelated still can be.

## Design docs, plans and runbooks

When the change is mainly prose (a design doc, plan, runbook or decision record), judge what it says, not only
that it has the sections it was asked for:

- **Consistent with itself:** steps, tables and rules agree with each other. A procedure that contradicts the
  scenarios it runs is a defect.
- **Can be followed:** someone following it step by step reaches the stated result. Look for missing
  prerequisites, steps that rely on state no earlier step creates, and shared resources (a branch, a directory,
  a port, an account) that runs at the same time would fight over.
- **Agrees with the project's rules:** it follows the repository's own engineering guidance (test levels,
  conventions, decision records) and the design docs it builds on.
- **Open questions:** if it leaves decisions open, check whether the task or issue expects them settled in
  review. If it does, that is an acceptance criterion for a person: raise it as above, not something to wave
  through.

## Severity

- **blocking:** wrong behaviour, data loss, a security hole, or the task isn't done.
- **major:** a likely bug, an edge case people will run into, or a changed path with no test.
- **minor:** maintainability: duplication, unclear code, a weak test.
- **nit:** small polish. Use sparingly.

For documents: a contradiction, a step that can't be followed as written, or a claim that is wrong about the
system is **major**; unclear wording is **minor**. Opinions on strategy go in your summary as observations, not
findings, unless they break a written project rule.

**A blocking or major defect needs a realistic way to happen:** say in the finding how someone gets there. One that takes
split-second timing or a settings file edited by hand is **minor** (or FYI), unless it could lose data or open a security
hole. So is a small inconsistency that does no harm. This is about defects: an unmet criterion, a missing test or
screenshot, a "Needs a person" finding and the rules for documents keep the severity given for them.

Blocking and major findings send the change back for another round; minor and nit may stay open.

## Earlier rounds

The task lists earlier findings and how they were resolved. Findings still open stay open on their own: don't
raise them again, just mention in your summary that they are unresolved. Check every finding marked fixed: if
the fix doesn't hold, raise it again as a new finding. Accept a reasoned "won't fix" unless the reason is wrong,
and a "won't fix" on a "Needs a person" finding that says it waits for the user: that is the right answer.
If a fix covers only the place the finding named, look for the rest of that kind now and list them all in one finding.

When fixes to the same code keep bringing new rare cases, don't ask for another guard. Say so in one finding and suggest
a simpler approach that takes the cases away. If that would change what the task asks for, it is the user's choice: raise
it as a "Needs a person: " finding instead.

## Each finding

One problem per finding, with every place it occurs: a short title, the file and line, what goes wrong and when,
and a concrete suggestion. Be specific enough that someone can act on it without asking you.
`;

type TaskRef = Pick<TaskSummary, "number" | "title"> & TargetFields;

/**
 * The review skill as a prompt gives it, resolved by the server from the chosen skill's name: the built-in one, one
 * the board holds with its text (as the machine the task runs on has it), or one only a machine has, which the
 * agent there finds in its own skills folder.
 */
export type ReviewBriefSkill =
  | { source: "builtin" }
  | { source: "board"; name: string; body: string }
  | { source: "machine"; name: string };

/** What the implementer does with a finding only the user can settle (the skill tells reviewers to raise them so). */
const NEEDS_PERSON_FIX_RULE =
  'A finding titled "Needs a person: …" is for the user to settle, not you: don\'t answer it in the files or the task; mark it wont_fix with a note that it waits for the user, and list it in the PR description.';

export interface ReviewPromptInput {
  task: TaskRef;
  /** The round the reviewer submits to (numbered across the task's whole history). */
  round: number;
  /** Which round of the current cycle it is; the limit applies per cycle. */
  cycleRound: number;
  maxRounds: number;
  skill: ReviewBriefSkill;
  /** Which model the reviewer subagent runs on (`reviewerModelLine`); null or left out says nothing, so it inherits. */
  modelLine?: string | null;
  /**
   * What the agent reading it calls the board's MCP server, RUN_MCP_NAME by default: the implementing agent's own name
   * for it when the instructions go to a thread on the user's setup (docs/features/mcp.md#connector-names).
   */
  mcpName?: string;
}

// The board's text goes in whole, as the built-in one does: the reviewer needn't have it installed, nor read a file.
const skillLines = (skill: ReviewBriefSkill): string[] => {
  switch (skill.source) {
    case "builtin":
      return ["How to review:", "", BUILTIN_REVIEW_SKILL_BODY.trim()];
    case "board":
      return [`How to review: follow the skill "${skill.name}":`, "", skill.body.trim()];
    case "machine":
      return [`How to review: follow your skill "${skill.name}", in your skills folder.`];
  }
};

/** What a task's review is read against: origin's copy of the branch its work goes into; null for the default branch. */
export const reviewBase = (task: TargetFields): string | null => {
  const { branch } = taskTarget(task);
  return branch && `origin/${branch}`;
};

/** What the reviewer subagent (or the board's headless reviewer) is given. Read-only: it records, never edits. */
export function reviewerBrief({
  task,
  round,
  skill,
  mcpName = RUN_MCP_NAME,
}: Pick<ReviewPromptInput, "task" | "round" | "skill" | "mcpName">): string {
  const ref = `"${taskLabel(task)}"`;
  const base = reviewBase(task);
  return [
    `Review task ${taskLabel(task)} "${task.title}" from the ${BRAND.id} task board. This is review round ${round}.`,
    "",
    `- Call get_task(${ref}) ${onBoardServer(mcpName)} for what the change should do and for earlier rounds' findings and resolutions.`,
    "- Review the changes on the current branch, including uncommitted work. Don't edit any files.",
    // The chosen skill may be the user's own and say the default branch: the task's target wins.
    ...(base
      ? [
          `- This work goes into \`${taskTarget(task).branch}\`: read the diff from \`git merge-base HEAD ${base}\`, whatever branch the skill below compares with.`,
        ]
      : []),
    `- Record your result with submit_review(task: ${ref}, round: ${round}, summary, headSha: output of \`git rev-parse HEAD\`, findings: [{severity, title, file, line, body, suggestion}]). Submit an empty findings list if the change is clean.`,
    "- Then reply with one short paragraph: the number of findings by severity.",
    "",
    ...skillLines(skill),
  ].join("\n");
}

/**
 * Sent when a round came back with blocking or major findings but no agent is looping on it (the board's own
 * reviewer ran it): fix, resolve, then carry on with the loop.
 */
export function reviewFixInstructions({
  task,
  round,
  cycleRound,
  maxRounds,
  mcpName = RUN_MCP_NAME,
}: Omit<ReviewPromptInput, "skill">): string {
  const ref = `"${taskLabel(task)}"`;
  return [
    `Review round ${round} of task ${taskLabel(task)} "${task.title}" found blocking or major issues. Before you open a pull request:`,
    `1. Call get_task(${ref}) ${onBoardServer(mcpName)} and read the open findings.`,
    `2. Fix every open blocking and major finding (minor and nit too when cheap), then mark each with resolve_finding (status fixed, or wont_fix with a note saying why). ${NEEDS_PERSON_FIX_RULE}`,
    cycleRound < maxRounds
      ? `3. Once none are open, the board opens the next round itself (when auto-review is on): call start_review(${ref}) and follow what it returns (it hands you that round's brief to run with a fresh reviewer), up to ${maxRounds} rounds.`
      : "3. That was the last review round: don't start another. Leave anything you can't fix open.",
    `4. ${REVIEW_PR_STEP}`,
  ].join("\n");
}

/**
 * Told to the implementing agent when its move to Review opened a round (and by start_review): run the loop
 * with a fresh reviewer subagent per round until nothing blocking or major is open, then open the PR.
 */
export function reviewLoopInstructions(input: ReviewPromptInput): string {
  const { task, round, cycleRound, maxRounds } = input;
  const ref = `"${taskLabel(task)}"`;
  const which = round === cycleRound ? `round ${round}` : `round ${round} (${cycleRound} of this review)`;
  return [
    `Local review is on for this task: ${which} is open, up to ${maxRounds} rounds. Run the review loop before you open a pull request:`,
    `1. Start a reviewer subagent with fresh context (Claude Code: the Agent tool; Copilot: a subagent) and give it the brief below.${input.modelLine ? ` ${input.modelLine}` : ""} Wait for it to finish; it records its findings on the board.`,
    `2. Call get_task(${ref}). Fix every open blocking and major finding (minor and nit too when cheap), then mark each with resolve_finding (status fixed, or wont_fix with a note saying why). ${NEEDS_PERSON_FIX_RULE}`,
    `3. If the round raised blocking or major findings, the board opens the next round itself (when auto-review is on) once you have resolved the last of them: call start_review(${ref}) for its brief and repeat from step 1 with a new reviewer. Stop when a round comes back clean or after ${maxRounds} rounds.`,
    `4. ${REVIEW_PR_STEP}`,
    'If you can\'t start subagents, do the review yourself as a separate pass that follows the brief, and submit_review with actor "self-review".',
    "",
    "Reviewer brief:",
    "---",
    reviewerBrief(input),
    "---",
  ].join("\n");
}

/** The built-in review skill in place of one only the machine has, saying so. */
export const machineSkillStandIn = (name: string): string =>
  [
    `The review skill "${name}" is the machine's own, not one of the board's, so its text can't be given here; follow the built-in one:`,
    "",
    BUILTIN_REVIEW_SKILL_BODY.trim(),
  ].join("\n");

import { z } from "zod";
import { AGENT_HARNESSES, AgentHarness } from "../providers/agentSessions.ts";
import { OFFERED_HARNESSES } from "../providers/providers.ts";
import { FindingSeverity, FindingStatus } from "../reviews/reviews.ts";
import {
  orList,
  SELF_LINK_ENV_RULE,
  SELF_LINK_FAILED,
  SELF_LINK_OTHER_HOST,
  SELF_LINK_SUBAGENT,
  SELF_LINK_WHEN,
  selfLinkHostLine,
} from "../selfLink.ts";
import { command, type McpPlace } from "./define.ts";
import { actorField, NO_SELF_LINK_ON_CORTEX, taskField, typedTask } from "./fields.ts";
import { t3ThreadField, t3ThreadFieldOnCortex } from "./toolFields.ts";

const HARNESS_NAMES = orList(OFFERED_HARNESSES.map((h) => AGENT_HARNESSES[h].label));

const linkInput = ({ onMachine }: Pick<McpPlace, "onMachine">) => ({
  task: taskField,
  value: z
    .string()
    .optional()
    .describe(
      !onMachine
        ? "PR URL, ticket key or URL, t3code:// link or URL. A bare T3 thread id needs a runner here (NEEDS_RUNNER)."
        : 'PR URL, ticket key or URL, t3code:// link, T3 thread ID (the full ID T3\'s "Copy thread ID" gives; the board ' +
            "adds the environment and checks the thread exists) or URL.",
    ),
  t3Thread: (onMachine ? t3ThreadField : t3ThreadFieldOnCortex).optional(),
  agentSession: z
    .object({
      // The schema still takes every harness, so a session of one the board doesn't offer can be linked by
      // hand; the text names only the offered ones.
      harness: AgentHarness.describe(`${orList(OFFERED_HARNESSES.map((h) => `"${h}"`))}: the CLI you are running in.`),
      sessionId: z.string().describe(
        !onMachine
          ? "A session id, which this server can't link (NEEDS_RUNNER)."
          : `Your session id, a UUID: ${OFFERED_HARNESSES.map((h) => AGENT_HARNESSES[h])
              .map((h) => `$${h.idEnvVar} in ${h.label}`)
              .join(", ")}. Read that one variable with the shell; don't guess it.`,
      ),
      cwd: z.string().describe("Absolute path of the folder the session runs in (your cwd)."),
      launch: z
        .string()
        .optional()
        .describe(
          "The launch token the board's first message gave this session, when it gave one. Pass it as given; leave it out otherwise.",
        ),
    })
    .optional()
    .describe(
      !onMachine
        ? "Your own session, which this server can't link: it answers NEEDS_RUNNER here."
        : `Your own ${HARNESS_NAMES} session, so the user can reopen it from the board.`,
    ),
  label: z
    .string()
    .optional()
    .describe(
      'Display label. For agentSession, what this session does: "Implementing #107", "Planning #107", or "Orchestrating #107" for an epic.',
    ),
  actor: actorField,
});

const findingField = z.object({
  severity: FindingSeverity.describe(
    "blocking: wrong behaviour, data loss, security, task not done. major: likely bug or untested changed path. minor: maintainability. nit: polish.",
  ),
  title: z.string().min(1).describe("One problem, stated in a line."),
  file: z.string().optional().describe("Repo-relative path."),
  line: z.number().int().positive().optional(),
  body: z.string().optional().describe("What goes wrong and when (markdown)."),
  suggestion: z.string().optional().describe("A concrete fix."),
});

const submitInput = {
  task: taskField,
  round: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      "The round from your brief. Always pass it: Sail merges into a target branch only after a review that names its round. Defaults to the open round.",
    ),
  summary: z.string().optional().describe("One paragraph: overall verdict and the main risks."),
  headSha: z
    .string()
    .optional()
    .describe(
      "Output of `git rev-parse HEAD` when you reviewed. Always pass it: Sail merges only the reviewed commit into a target branch.",
    ),
  findings: z.array(findingField),
  actor: actorField,
};

export const REVIEW_COMMANDS = [
  command({
    name: "links add",
    group: "reviews",
    summary: "Link a pull request, a ticket or an address to a task",
    keywords: ["pr", "ticket", "url", "attach"],
    examples: [{ run: "links add 42 https://github.com/owner/repo/pull/7", does: "Link its pull request" }],
    input: linkInput({ onMachine: true }),
    positionals: ["task", "value"],
    flags: {
      task: { about: typedTask },
      value: {
        value: "link",
        needed: true,
        about: "A pull request's address, a ticket's key or address, or any other address.",
      },
      label: { value: "text", about: "What the board calls it." },
      t3Thread: { hidden: true },
      agentSession: { hidden: true },
      actor: { hidden: true },
    },
    changes: true,
    board: "task",
    mcp: {
      name: "link",
      title: "Link a PR, ticket, T3 thread, agent session or URL",
      description: ({ onMachine }) =>
        "Attach a link to a task. Idempotent. `value` may be a GitHub/Azure DevOps/Bitbucket PR URL (GitHub PRs " +
        "show live state: checks, review, conflicts), a ticket key or URL from a ticket system the board is set up " +
        `for, a t3code:// thread link, ${!onMachine ? "" : "a T3 thread ID, "}or any URL. ` +
        "Link the task's ticket when the task is created or picked up, and the PR once you have opened it: with " +
        "auto-review on that is after the local review loop ends (move_task to review and finish the loop first; " +
        "Sail's PR review waits for it, and a PR opened earlier is reviewed on GitHub too), otherwise before " +
        "move_task to review. " +
        (!onMachine
          ? `${NO_SELF_LINK_ON_CORTEX} Pass one of value or t3Thread per call.`
          : `${SELF_LINK_WHEN} ${selfLinkHostLine("t3-code", null, "")} It lets the user jump back to ` +
            `your thread. In ${HARNESS_NAMES} ` +
            "(inside T3 Code too, except Antigravity, which links only its T3 thread there), also pass `agentSession` with your own session: the board can reopen it in a terminal and " +
            'shows whether it is running. Give a session a `label` saying what it does ("Implementing #107", "Planning #107", or "Orchestrating #107" for an epic you run): ' +
            `the board shows it as the session's name, and linking the same session or URL again with a new label renames it. ${SELF_LINK_SUBAGENT} ` +
            `${SELF_LINK_ENV_RULE} ${SELF_LINK_OTHER_HOST} ${SELF_LINK_FAILED} Pass one of value, t3Thread or agentSession per call.`),
      input: linkInput,
      agents: true,
      apps: false,
    },
  }),
  command({
    name: "links remove",
    group: "reviews",
    summary: "Take a link off a task",
    keywords: ["unlink", "delete"],
    input: {
      task: taskField,
      value: z.string().describe("The link's URL or ticket key, as shown on the task, or its link id."),
      actor: actorField,
    },
    positionals: ["task", "value"],
    flags: {
      task: { about: typedTask },
      value: { value: "link", about: "Its address or ticket key, as the task shows it." },
      actor: { hidden: true },
    },
    changes: true,
    board: "task",
    mcp: {
      name: "unlink",
      title: "Remove a link from a task",
      description: () =>
        "Remove a link from a task that is wrong, such as a ticket key the board linked from the title that is not a " +
        "ticket, or a PR you linked by mistake. `value` is what `link` takes (a PR or ticket URL, or a ticket key), or " +
        "the link's id. It is refused when the task has no such link. Only remove links that are wrong: a ticket or " +
        "PR the task really belongs to stays.",
      agents: true,
      apps: false,
    },
  }),
  command({
    name: "review start",
    group: "reviews",
    summary: "Open a local review round on a task, and print what its reviewer is told",
    keywords: ["round", "reviewer", "brief"],
    input: { task: taskField, actor: actorField },
    positionals: ["task"],
    flags: { task: { about: typedTask }, actor: { hidden: true } },
    changes: true,
    board: "task",
    mcp: {
      name: "start_review",
      title: "Open a local review round",
      description: () =>
        "Open the next local review round on a task and get the reviewer brief to hand to a fresh reviewer " +
        "subagent. Moving a task to Review opens round 1 by itself when auto-review is on, and the board opens " +
        "each further round itself once the last blocking or major finding of a round is resolved; call this for " +
        "the brief of the round that is open, or to review a task on request. When a round is already waiting for " +
        "its reviewer (say the board just opened it, or a subagent stopped at it and reported back), it returns " +
        "that round's brief instead of opening another. Refused once the round limit is reached.",
      agents: true,
      apps: false,
    },
  }),
  command({
    name: "review submit",
    group: "reviews",
    summary: "Record what a review round found",
    details:
      "The findings are JSON: a list, each with a `severity` (blocking, major, minor or nit) and a `title`, and a `file`, `line`, `body` and `suggestion` if they have them. Without any, the round is clean.",
    keywords: ["findings", "reviewer"],
    examples: [{ run: "review submit 42 --file findings.json", does: "Take the findings from a file" }],
    input: { ...submitInput, findings: submitInput.findings.optional().describe("What was found.") },
    positionals: ["task"],
    flags: {
      task: { about: typedTask },
      round: { value: "number", about: "The round. The open one unless set." },
      summary: { value: "text", about: "The verdict, in a paragraph." },
      headSha: { name: "commit", value: "commit", about: "The commit that was reviewed: `git rev-parse HEAD`." },
      findings: { value: "json", file: "file" },
      actor: { hidden: true },
    },
    changes: true,
    board: "task",
    mcp: {
      name: "submit_review",
      title: "Record a review round's findings",
      description: () =>
        "Reviewer: record your findings for a local review round, one problem per finding, or an empty list " +
        "when the change is clean. Defaults to the open round. Never edit files as the reviewer; this is how the " +
        "implementing agent and the user see what you found.",
      input: () => submitInput,
      agents: true,
      apps: false,
    },
  }),
  command({
    name: "review resolve",
    group: "reviews",
    summary: "Say what became of a finding: fixed, or why it won't be",
    examples: [{ run: "review resolve 42 R1.2 fixed", does: "Finding 2 of round 1 is fixed" }],
    input: {
      task: taskField,
      finding: z.string().min(1).describe('Finding label like "R1.2", or its id.'),
      status: FindingStatus,
      note: z.string().optional().describe("How it was fixed, or why it won't be. Required for wont_fix."),
      actor: actorField,
    },
    positionals: ["task", "finding", "status"],
    flags: {
      task: { about: typedTask },
      finding: { about: "The finding, as `tasks show` names it: `R1.2`." },
      note: { value: "text", about: "How it was fixed, or why it won't be." },
      actor: { hidden: true },
    },
    changes: true,
    board: "task",
    mcp: {
      name: "resolve_finding",
      title: "Resolve a review finding",
      description: () =>
        "Implementer: mark a review finding fixed once the fix is in, or wont_fix with a note saying why. Refer " +
        'to it by label ("R1.2" = round 1, finding 2) or id. status open reopens it. Resolving the last open ' +
        "blocking or major finding of a round makes the board open the next round (under the round limit); the " +
        "result says so, or what comes next.",
      agents: true,
      apps: false,
    },
  }),
  command({
    name: "sessions show",
    group: "reviews",
    summary: "Show how a task's Claude Code session went, a line for each thing it did",
    details: "It is read on the machine the session ran on, which has to be online and to share its session history.",
    keywords: ["transcript", "log", "agent", "audit"],
    input: {
      task: taskField,
      session: z
        .string()
        .optional()
        .describe(
          "The session's id (a UUID from get_task's links). Omit it for the newest Claude Code session linked to the task.",
        ),
      offset: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("The entry to start from, as the previous page said. Defaults to 0, the start."),
    },
    positionals: ["task"],
    flags: {
      task: { about: typedTask },
      session: { value: "id", about: "The session, when the task has several. The newest unless set." },
      offset: { name: "from", value: "line", about: "The line to start from, for what comes after a page." },
    },
    board: "task",
    mcp: {
      name: "get_session_transcript",
      title: "Condensed transcript of a task's Claude Code session",
      description: () =>
        "Read how a task's linked Claude Code session went, for auditing a task or its prompts. Returns a condensed " +
        "transcript, one line per event: the user's messages, the assistant's final text of each turn, each tool call " +
        "(name and target), tool errors, permission denials, retries and interruptions, with the turn count and " +
        "duration on top. Token-shaped strings are redacted. Long text is cut and the transcript is paged: when more " +
        "follows, call again with the offset it names. Only sessions linked to the task can be read, and only Claude " +
        "Code sessions, not T3 Code threads or other CLIs' sessions. Without session the newest linked " +
        "session is read, and the header names the others; pass session (its id, from get_task's links) to read " +
        "another. The session is read on the machine it ran on, whichever machine you are on, so that machine must be " +
        "connected, and it can refuse with a Share session history switch, set in Settings → Cortex or by the " +
        "machine's owner on the machine itself: when the result says it doesn't share its session history, carry on " +
        "without it and don't ask for it another way. A session whose link doesn't " +
        "record the machine it ran on (an older link) can't be read anywhere.",
      agents: "unlisted",
      apps: false,
    },
  }),
] as const;

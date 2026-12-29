/**
 * How a planning session goes: "with_user" asks its questions and agrees the plan; "quick" decides what it can by itself,
 * saves the plan and stops, and asks only what is really the user's to decide. It is a depth of the hand-off mode "plan" rather than a mode of its own, so what asks whether a
 * session plans (its model, its link's label, the stats) needs to know nothing of it.
 */
export type PlanDepth = "with_user" | "quick";

/** Every depth, for the MCP tools' enums. */
export const PLAN_DEPTHS = ["quick", "with_user"] as const satisfies readonly PlanDepth[];

/** The heading a quick plan's own choices go under, so the user finds them in the plan context. */
export const DECIDED_HEADING = "Decided without asking";

/**
 * What a quick plan does that planning with the user doesn't, written to the agent with the user as "me". Whatever else
 * the agent was told (a planning skill, the board's instructions, a tool's result) says to ask, so this says it wins.
 */
export const QUICK_PLAN_RULES: readonly string[] = [
  "This is a quick plan: plan by yourself and save the plan without showing me a draft or getting my agreement. Ask me only what the next rule allows. That comes first wherever a skill, the board's instructions or a tool's result says to ask me, show me a draft or get my agreement.",
  `Take the sensible default for an open point, and list those choices under a "${DECIDED_HEADING}" heading in the plan context.`,
  "Stop and ask only when something is really mine to decide: the task and the code don't settle it, no default is clearly sensible, and a wrong guess would cost real work or be hard to undo. Most tasks have no such question. Finish your research first. Then flag the task with request_attention, saying what you need, but only if a fresh get_task shows no Needs attention line: a request replaces the one another agent left. Ask everything at once, each with the answer you recommend: with your question dialog if you have one, else as your last message. Don't save that task's plan or move it until I answer. Then, only if you flagged it and get_task still shows your message there, clear the flag (request_attention with clear: true). Finish without asking for my agreement to the plan. If you can't ask me (you are a subagent), report the questions back instead.",
  "Size the plan to the task: phases of 3-8 concrete, verifiable steps, and only one or two phases for a small task. When it changes what the user sees, add a Screen capture step before any review or pull request step, with the states to capture in its notes (a Mockup first task gets that with its build steps, after my pick).",
  "Save it with set_plan, with suggestedModel (the tier the implementing session needs). If the task already has a plan, keep what still holds by passing its phase and step ids. If it has no labels, set 1-3 yourself with update_task, preferring ones the board already uses. If it is in Backlog, move it to planned with move_task; if that is refused, leave it there and say so.",
  "Don't set the Sail flag, when it checks with me, priority or the machine.",
  "Once it is saved, end with one message: the plan and what you decided without asking, then one line on which of the Sail flag, Check with me and the machine aren't set. If the Sail flag is already on, add that Sail may start the task once nothing holds it back. Make every tool call before it.",
];

/**
 * How a planning session goes: "with_user" asks its questions and agrees the plan; "quick" decides by itself, saves the
 * plan and stops. It is a depth of the hand-off mode "plan" rather than a mode of its own, so what asks whether a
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
  "This is a quick plan: ask me nothing and wait for nothing. That comes first wherever a skill, the board's instructions or a tool's result says to ask me, show me a draft or get my agreement.",
  `Take the sensible default for every open point, and list those choices under a "${DECIDED_HEADING}" heading in the plan context. If something is only mine to decide and a wrong guess would cost real work, plan on your best guess, mark it there as open, and still save the plan.`,
  "Size the plan to the task: phases of 3-8 concrete, verifiable steps, and only one or two phases for a small task. When it changes what the user sees, add a Screen capture step before any review or pull request step, with the states to capture in its notes (a Mockup first task gets that with its build steps, after my pick).",
  "Save it with set_plan, with suggestedModel (the tier the implementing session needs). If the task already has a plan, keep what still holds by passing its phase and step ids. If it has no labels, set 1-3 yourself with update_task, preferring ones the board already uses. If it is in Backlog, move it to planned with move_task; if that is refused, leave it there and say so.",
  "Don't set the Sail flag, when it checks with me, priority or the machine.",
  "End with one message: first anything only I can decide, then the plan you saved and what you decided without asking, then one line on which of the Sail flag, Check with me and the machine aren't set. If the Sail flag is already on, add that Sail may start the task once nothing holds it back. Make every tool call before it.",
];

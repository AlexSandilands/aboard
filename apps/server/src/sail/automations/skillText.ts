import type { ReviewSkillRef } from "@repo/contracts";
import type { Services } from "../../services/types.ts";

/**
 * A skill setting's text for a prompt that carries it, so the agent needs no file outside its checkout: the board's
 * skill (services.skills) as the run's machine has it. Null for a built-in, whose text the prompt has, and for a skill
 * the board doesn't hold, which is one of a machine's own, installed there (docs/features/mcp.md#the-boards-skills).
 */
export function heldSkillText(
  services: Pick<Services, "skills">,
  skill: ReviewSkillRef,
  machineId: string | null | undefined,
): string | null {
  return skill.source === "builtin" ? null : services.skills.instructions(skill.name, machineId);
}

/**
 * The machine a run on a task carries its skill text for: the one it was sent to, whose installed copy its agent sees,
 * else the task's holder. On Cortex a task no machine holds still runs on one (`taskWorkMachine`, recorded as `sentTo`).
 */
export const runSkillMachine = (
  services: Pick<Services, "holds">,
  run: { sentTo?: { id: string } | null },
  taskId: string,
): string | null => run.sentTo?.id ?? services.holds.get(taskId)?.machineId ?? null;

/** The line a prompt gives for a skill the board doesn't hold: it is installed on the machine, at the path it said. */
export const readSkillLine = (skill: { name: string; path: string }): string =>
  `Read the skill "${skill.name}" at ${skill.path} and follow it.`;

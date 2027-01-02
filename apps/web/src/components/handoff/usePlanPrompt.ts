import { offSkillText, planTasksPrompt, type PlanDepth, type Project, type TaskSummary } from "@repo/contracts";
import { boardUrl } from "~/lib/boardAddress";
import { useSettingsSelect } from "~/state/queries";
import { useSkillLibrary } from "~/state/skills";
import { planSkillOf } from "./handoff.logic";

/** What the prompt says of where it goes: the name its agent has the board under, and what the board starts with it. */
export type PlanPromptFor = (where: Pick<Parameters<typeof planTasksPrompt>[0], "mcpName" | "startedIn">) => string;

/** The planning prompt for these tasks, with the skill the project (or the board) chose. */
export function usePlanPrompt(project: Project, tasks: readonly TaskSummary[], depth: PlanDepth): PlanPromptFor {
  const planSkill = useSettingsSelect((s) => s.planSkill);
  const skills = useSkillLibrary().data;
  const skill = planSkillOf(project, planSkill ? { planSkill } : undefined);
  return (where) =>
    planTasksPrompt({
      project,
      tasks,
      skill,
      depth,
      skillText: offSkillText(skill, skills ?? []),
      boardUrl: boardUrl(),
      ...where,
    });
}

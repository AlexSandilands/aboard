import { reviewSkillName, type AppSettings, type Project } from "@repo/contracts";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "~/components/ui/select";
import { Switch } from "~/components/ui/switch";
import { skillOptions } from "~/components/review/review.logic";
import { useUpdateProject, useUpdateSettings } from "~/state/mutations";
import { useOverridingProjects, useSkills } from "~/state/queries";
import { HeadlessReviewerRows } from "./HeadlessReviewerRows";
import { OpModelRow } from "./OpModelRow";
import { PlanSkillRow } from "./PlanSkillRows";
import { ReviewSkillSelect } from "./ReviewSkillSelect";
import { OverriddenInProjects } from "./shell/SettingsScope";
import { SettingsLink, SettingsRow, SettingsSection } from "./shell/settingsLayout";

const ROUND_LIMITS = [1, 2, 3, 4, 5].map((n) => ({ value: String(n), label: `${n} round${n === 1 ? "" : "s"}` }));

/** How tasks are planned and reviewed, board-wide. A project can pick its own skills and reviewer under Projects. */
export function ReviewSettingsSection({ settings }: { settings: AppSettings }) {
  const updateSettings = useUpdateSettings();
  const skills = useSkills(null).data ?? [];
  const overriding = useOverridingProjects("reviewSkill");
  const overridingModel = useOverridingProjects("reviewModel");
  return (
    <SettingsSection id="tasks.review.settings" title="Planning and review">
      <PlanSkillRow settings={settings} />
      <SettingsRow
        id="tasks.review.before-pr"
        title="Review before the PR"
        description="A fresh agent reviews the work locally, and what it finds is fixed first"
        info="When an agent moves a task to Review, it runs a review loop with a fresh reviewer subagent and fixes what it finds first. Tasks can turn this off or on for themselves."
        control={
          <Switch
            aria-label="Review before the PR"
            checked={settings.autoReview}
            onCheckedChange={(checked) => updateSettings.mutate({ autoReview: checked })}
          />
        }
      />
      <SettingsRow
        id="tasks.review.skill"
        title="Review skill"
        description="The instructions the local reviewer works from"
        info={
          <>
            The board&apos;s skills (<SettingsLink to="agents.skills">Skills</SettingsLink>) and those your machines
            have of their own are listed. A project can pick its own under Projects.
          </>
        }
        status={
          overriding.length > 0 ? (
            <OverriddenInProjects projects={overriding} target="project.overrides.review-skill" />
          ) : null
        }
        control={
          <ReviewSkillSelect
            ariaLabel="Review skill"
            options={skillOptions(skills, settings.reviewSkill)}
            value={settings.reviewSkill}
            onChange={(skill) => {
              if (skill) updateSettings.mutate({ reviewSkill: skill });
            }}
          />
        }
      />
      <OpModelRow
        op="reviewer"
        title="Reviewer model"
        status={
          overridingModel.length > 0 ? (
            <OverriddenInProjects projects={overridingModel} target="project.overrides.reviewer" />
          ) : null
        }
      />
      <SettingsRow
        id="tasks.review.rounds"
        title="Rounds"
        description="The agent stops after this many rounds and flags open blocking or major findings."
        control={
          <Select
            items={ROUND_LIMITS}
            value={String(settings.reviewMaxRounds)}
            onValueChange={(value) => {
              if (value) updateSettings.mutate({ reviewMaxRounds: Number(value) });
            }}
          >
            <SelectTrigger size="sm" className="sm:w-32" aria-label="Rounds">
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              {ROUND_LIMITS.map((r) => (
                <SelectItem key={r.value} value={r.value}>
                  {r.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      <HeadlessReviewerRows settings={settings} />
    </SettingsSection>
  );
}

/** Projects › overrides: the project's review skill, which beats the board's. */
export function ProjectReviewSkillRow({ project, settings }: { project: Project; settings: AppSettings }) {
  const updateProject = useUpdateProject();
  const skills = useSkills(project.id).data ?? [];
  return (
    <SettingsRow
      id="project.overrides.review-skill"
      title="Review skill"
      description="The instructions this project's local reviewer works from"
      override={
        project.reviewSkill
          ? { label: "review skill", onReset: () => updateProject.mutate({ id: project.id, reviewSkill: null }) }
          : null
      }
      control={
        <ReviewSkillSelect
          ariaLabel={`Review skill for ${project.title}`}
          options={skillOptions(skills, project.reviewSkill, {
            inheritLabel: `Default (${reviewSkillName(settings.reviewSkill)})`,
          })}
          value={project.reviewSkill}
          onChange={(reviewSkill) => updateProject.mutate({ id: project.id, reviewSkill })}
        />
      }
    />
  );
}

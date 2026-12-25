import { overrideValue, type Project } from "@repo/contracts";
import { inheritDetail, resolvesTo, type ResolvesTo } from "~/components/models/choicePicker.logic";
import { ModelChoicePicker } from "~/components/models/ModelChoicePicker";
import { OPERATION_DESCRIPTIONS } from "~/components/models/operations.logic";
import { useUpdateProject } from "~/state/mutations";
import { useSettings } from "~/state/queries";
import { CONTROL_PICKER } from "../agents/SplitCard";
import { NeedsProvider } from "../NeedsProvider";
import { SettingsRow } from "../shell/settingsLayout";

/** Projects › overrides: the project's own reviewer model, which its tasks use unless they pick one. */
export function ProjectReviewerRow({ project }: { project: Project }) {
  const settings = useSettings().data;
  const updateProject = useUpdateProject();
  if (!settings) return null;
  const ctx = { projectOverride: project.reviewModel };
  const reviewer = resolvesTo("reviewer", ctx, settings);
  const board = resolvesTo("boardReviewer", ctx, settings);
  const line = ({ text, providerFor }: ResolvesTo) =>
    providerFor === undefined ? text.replace(/^Resolves to /, "") : <NeedsProvider providerFor={providerFor} />;
  return (
    <SettingsRow
      id="project.overrides.reviewer"
      title="Reviewer model"
      info={`${OPERATION_DESCRIPTIONS.reviewer} For this project it is also the backup reviewer's model, which needs a provider that can return structured output. A task can still pick its own.`}
      override={
        project.reviewModel
          ? { label: "reviewer model", onReset: () => updateProject.mutate({ id: project.id, reviewModel: null }) }
          : null
      }
      status={
        // Neither can run: one line, not each reason naming its role and the same page.
        !project.reviewModel && reviewer.ok && board.ok ? (
          "What Tasks says, unless you pick one here."
        ) : !reviewer.ok && !board.ok ? (
          <NeedsProvider providerFor="" />
        ) : (
          <>
            <span className="block">Reviewer: {line(reviewer)}</span>
            <span className="block">Backup reviewer: {line(board)}</span>
          </>
        )
      }
      control={
        <ModelChoicePicker
          op="reviewer"
          value={project.reviewModel}
          inherit={{ label: "Default", detail: inheritDetail("reviewer", {}, settings) }}
          ariaLabel={`Reviewer model for ${project.title}`}
          size="sm"
          className={CONTROL_PICKER}
          onChange={(next) => updateProject.mutate({ id: project.id, reviewModel: overrideValue(next) })}
        />
      }
    />
  );
}

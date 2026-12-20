import { AUTOMATION_EXAMPLES, AUTOMATION_RECIPES } from "@repo/contracts";
import { useNavigate, useParams, useSearch } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { AutomationRequestReview } from "~/components/sail/AutomationRequestReview";
import { CustomAutomationEditorForm } from "~/components/sail/CustomAutomationEditorForm";
import { CustomAutomationImportForm } from "~/components/sail/CustomAutomationImportForm";
import { SailTabPage } from "~/components/sail/SailPage";
import { emptyCustomForm, formFromCustom } from "~/components/sail/customAutomations.logic";
import { RunHistory } from "~/components/sail/RunHistory";
import { emptyRuleForm, formFromRule } from "~/components/recurring/recurring.logic";
import { RuleEditorForm } from "~/components/recurring/RuleEditorForm";
import { TemplateEditorForm } from "~/components/templates/TemplateEditorForm";
import { emptyForm, formFromTemplate } from "~/components/templates/templates.logic";
import { useAutomationRequest, useCustomAutomations } from "~/state/customAutomations";
import { boardToday } from "~/lib/boardClock.logic";
import { useBoard, useBoardClock, useTemplates } from "~/state/queries";
import { useRecurringRules } from "~/state/recurring";
import { EditorPage } from "../EditorFrame";
import { SettingsLink } from "../shell/settingsLayout";
import { editorListSection, type SettingsGroupId } from "../shell/settingsNav.logic";
import { FROM_SETTINGS_LIST, useLeaveEditor } from "../shell/settingsNavigation";
import { SettingsScroller, SettingsTopBar } from "../shell/SettingsShell";

/** Where the rule editor returns to: the Recurring tasks automation, showing the project's rules. */
const RECURRING_LIST = editorListSection("project");

/** "new" in an editor's URL stands for one not saved yet. */
const NEW = "new";

/** An editor sub-page: the top bar's crumbs end with what is being edited, and the form in the page. */
function EditorShell({ group, label, children }: { group: SettingsGroupId; label: string; children: ReactNode }) {
  return (
    <>
      <SettingsTopBar group={group} editor={label} />
      <SettingsScroller>
        <EditorPage>{children}</EditorPage>
      </SettingsScroller>
    </>
  );
}

/** Shown in place of a form while its data loads, or when what it would edit is gone. */
function EditorMessage({ children, back }: { children: ReactNode; back?: { to: string; label: string } }) {
  return (
    <p className="px-3 text-sm text-muted-foreground sm:px-4">
      {children}
      {back ? (
        <>
          {" "}
          <SettingsLink to={back.to}>{back.label}</SettingsLink>
        </>
      ) : null}
    </p>
  );
}

/** Route component for `/settings/tasks/templates/$templateId`. */
export function TemplateEditorPage() {
  const { templateId } = useParams({ from: "/_app/settings/tasks/templates/$templateId" });
  const templates = useTemplates();
  const leaveEditor = useLeaveEditor();
  const back = () => leaveEditor("tasks");
  const isNew = templateId === NEW;
  const template = isNew ? null : templates.data?.find((t) => t.id === templateId);
  return (
    <EditorShell group="tasks" label={isNew ? "New template" : `Template: ${template?.name ?? "…"}`}>
      {isNew || template ? (
        <EditingControls className="space-y-8">
          <TemplateEditorForm
            key={templateId}
            templateId={template?.id ?? null}
            initial={template ? formFromTemplate(template) : emptyForm()}
            onCancel={back}
            onDone={back}
          />
        </EditingControls>
      ) : templates.data || templates.error ? (
        <EditorMessage back={{ to: "tasks.new-tasks", label: "Back to templates" }}>
          {templates.error ? templates.error.message : "This template no longer exists."}
        </EditorMessage>
      ) : (
        <EditorMessage>Loading template...</EditorMessage>
      )}
    </EditorShell>
  );
}

/** Route component for `/settings/sail/custom/$customId`. */
export function CustomAutomationEditorPage() {
  const { customId } = useParams({ from: "/_app/settings/sail/custom/$customId" });
  const customs = useCustomAutomations();
  const leaveEditor = useLeaveEditor();
  const back = () => leaveEditor("sail");
  const isNew = customId === NEW;
  const custom = isNew ? null : customs.data?.find((c) => c.id === customId);
  return (
    <EditorShell group="sail" label={isNew ? "New automation" : `Automation: ${custom?.name ?? "…"}`}>
      {isNew || custom ? (
        <EditingControls className="space-y-8">
          <CustomAutomationEditorForm
            key={customId}
            customId={custom?.id ?? null}
            initial={custom ? formFromCustom(custom) : emptyCustomForm()}
            onCancel={back}
            onDone={back}
          />
        </EditingControls>
      ) : customs.data || customs.error ? (
        <EditorMessage back={{ to: "sail.automations", label: "Back to automations" }}>
          {customs.error ? customs.error.message : "This automation no longer exists."}
        </EditorMessage>
      ) : (
        <EditorMessage>Loading automation...</EditorMessage>
      )}
    </EditorShell>
  );
}

/** Route component for `/settings/sail/custom/$customId/review`: what an agent asks for. */
export function AutomationRequestPage() {
  const { customId } = useParams({ from: "/_app/settings/sail/custom/$customId/review" });
  const customs = useCustomAutomations();
  const custom = customs.data?.find((c) => c.id === customId);
  const request = useAutomationRequest(customId);
  // Either read failing, or the list without it, ends the wait: it would otherwise say Loading for good.
  const failed = request.error ?? customs.error;
  const navigate = useNavigate();
  const leaveEditor = useLeaveEditor();
  const back = () => leaveEditor("sail");
  return (
    <EditorShell group="sail" label={`Automation: ${custom?.name ?? "…"}`}>
      {custom && request.data ? (
        <EditingControls className="space-y-8">
          <AutomationRequestReview
            custom={custom}
            request={request.data}
            onDone={back}
            onCancel={back}
            onEdit={() => void navigate({ to: "/settings/sail/custom/$customId", params: { customId }, search: {} })}
            onRefused={() => void request.refetch()}
          />
        </EditingControls>
      ) : failed || request.data === null || (customs.data && !custom) ? (
        <EditorMessage back={{ to: "sail.automations", label: "Back to automations" }}>
          {failed
            ? failed.message
            : request.data === null
              ? "Nothing here waits for you."
              : "This automation no longer exists."}
        </EditorMessage>
      ) : (
        <EditorMessage>Loading automation...</EditorMessage>
      )}
    </EditorShell>
  );
}

/** Route component for `/settings/sail/runs/$automation`: the Runs tab, filtered by the search params. */
export function SailRunsPage() {
  const { automation } = useParams({ from: "/_app/settings/sail/runs/$automation" });
  const search = useSearch({ from: "/_app/settings/sail/runs/$automation" });
  const navigate = useNavigate();
  return (
    <SailTabPage tab="runs">
      <RunHistory
        key={automation}
        automation={automation}
        search={search}
        onSearch={(next) =>
          void navigate({
            to: "/settings/sail/runs/$automation",
            params: { automation },
            search: next,
            replace: true,
            // Keeps the "opened from the list" mark, so Back still steps out of the history page in one go.
            state: (prev) => prev,
          })
        }
        onAutomation={(next) =>
          void navigate({
            to: "/settings/sail/runs/$automation",
            params: { automation: next },
            search: { ...search },
            replace: true,
            state: (prev) => prev,
          })
        }
      />
    </SailTabPage>
  );
}

/** Route component for `/settings/sail/custom/import`, `?recipe=` for one of the recipes. */
export function CustomAutomationImportPage() {
  const leaveEditor = useLeaveEditor();
  const navigate = useNavigate();
  const recipeId = useSearch({ from: "/_app/settings/sail/custom/import", select: (search) => search.recipe });
  const recipe = AUTOMATION_RECIPES.find((r) => r.id === recipeId);
  return (
    <EditorShell group="sail" label={recipe ? `Recipe: ${recipe.title}` : "Import automation"}>
      <EditingControls className="space-y-8">
        <CustomAutomationImportForm
          examples={AUTOMATION_EXAMPLES}
          initial={recipe?.bundle}
          onCancel={() => leaveEditor("sail")}
          // Straight to the new automation: it comes in off, with its tools still to check.
          onDone={(customId) =>
            void navigate({
              to: "/settings/sail/custom/$customId",
              params: { customId },
              search: {},
              replace: true,
              state: FROM_SETTINGS_LIST,
            })
          }
        />
      </EditingControls>
    </EditorShell>
  );
}

/** Route component for `/settings/project/recurring/$ruleId?project=`. */
export function RuleEditorPage() {
  const { ruleId } = useParams({ from: "/_app/settings/project/recurring/$ruleId" });
  const projectId = useSearch({ from: "/_app/settings/project/recurring/$ruleId", select: (search) => search.project });
  const board = useBoard();
  const project = board.data?.projects.find((p) => p.id === projectId);
  if (!projectId || !project) {
    // Archived projects aren't in the snapshot either, so this also covers a project archived since.
    const message = !projectId
      ? "No project was given for this rule."
      : board.data
        ? "This project no longer exists, or is archived."
        : board.error
          ? board.error.message
          : "Loading project...";
    return (
      <EditorShell group="sail" label="Recurring task">
        <EditorMessage back={{ to: RECURRING_LIST, label: "Back to recurring tasks" }}>{message}</EditorMessage>
      </EditorShell>
    );
  }
  return <RuleEditor key={`${projectId}/${ruleId}`} projectId={projectId} ruleId={ruleId} />;
}

function RuleEditor({ projectId, ruleId }: { projectId: string; ruleId: string }) {
  const rules = useRecurringRules(projectId);
  const clock = useBoardClock();
  const leaveEditor = useLeaveEditor();
  const back = () => leaveEditor("project");
  const isNew = ruleId === NEW;
  const rule = isNew ? null : rules.data?.find((r) => r.id === ruleId);
  return (
    <EditorShell group="sail" label={isNew ? "New recurring task" : `Recurring task: ${rule?.name ?? "…"}`}>
      {isNew || rule ? (
        <EditingControls className="space-y-8">
          <RuleEditorForm
            projectId={projectId}
            ruleId={rule?.id ?? null}
            initial={rule ? formFromRule(rule, boardToday(clock)) : emptyRuleForm(boardToday(clock))}
            onCancel={back}
            onDone={back}
          />
        </EditingControls>
      ) : rules.data || rules.error ? (
        <EditorMessage back={{ to: RECURRING_LIST, label: "Back to recurring tasks" }}>
          {rules.error ? rules.error.message : "This rule no longer exists."}
        </EditorMessage>
      ) : (
        <EditorMessage>Loading rule...</EditorMessage>
      )}
    </EditorShell>
  );
}

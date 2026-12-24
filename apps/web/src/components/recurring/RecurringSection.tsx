import { describeSchedule, type Project, type RecurringRuleView } from "@repo/contracts";
import { useNavigate } from "@tanstack/react-router";
import { PencilIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";
import { DetailSection } from "~/components/settings/agents/SplitCard";
import { ProjectPicker, useScopeParam } from "~/components/settings/shell/SettingsScope";
import { scopeProject, scopeProjects } from "~/components/settings/shell/settingsScope.logic";
import { SettingsNote, SettingsRow } from "~/components/settings/shell/settingsLayout";
import { FROM_SETTINGS_LIST } from "~/components/settings/shell/settingsNavigation";
import { ConfirmDialog } from "~/components/task/ConfirmDialog";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Switch } from "~/components/ui/switch";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { boardToday, withZone } from "~/lib/boardClock.logic";
import { useSailOverview, useBoard, useBoardClock } from "~/state/queries";
import {
  useCreateRecurringRule,
  useDeleteRecurringRule,
  useRecurringRules,
  useUpdateRecurringRule,
} from "~/state/recurring";
import { anchorSchedule, lastTaskLabel, nextDueLabel, remainingSuggestions } from "./recurring.logic";

function IconAction({
  label,
  onClick,
  destructive,
  children,
}: {
  label: string;
  onClick: () => void;
  destructive?: boolean;
  children: React.ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            size="icon-xs"
            variant={destructive ? "ghost-destructive" : "ghost-muted"}
            aria-label={label}
            onClick={onClick}
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipPopup side="top">{label}</TooltipPopup>
    </Tooltip>
  );
}

/**
 * A project's rules as rows, each with its switch, next run and last task, and the dialog that confirms a delete. It
 * is the body of each project's group in the Recurring tasks detail in Settings → Automations.
 */
export function ProjectRuleRows({ project, withAdd = false }: { project: Project; withAdd?: boolean }) {
  const navigate = useNavigate();
  const onEdit = (ruleId: string) =>
    void navigate({
      to: "/settings/automations/recurring/$ruleId",
      params: { ruleId },
      // The editor's `?project=` is the rule's project.
      search: { project: project.id },
      state: FROM_SETTINGS_LIST,
    });
  const rules = useRecurringRules(project.id);
  const clock = useBoardClock();
  const paused = useBoard().data?.sail.paused ?? false;
  const dryRun = useSailOverview().data?.engine.dryRun ?? false;
  // A rule has no switch above it any more: it acts unless Sail is paused or previewing everything.
  const running = !paused && !dryRun;
  const update = useUpdateRecurringRule();
  const remove = useDeleteRecurringRule();
  const [deleting, setDeleting] = useState<RecurringRuleView | null>(null);
  const list = rules.data ?? [];

  return (
    <>
      {list.length === 0 ? (
        <SettingsRow
          title={rules.error ? "Couldn't load the rules" : "No recurring tasks"}
          description={
            rules.error ? rules.error.message : withAdd ? "Add a rule below." : "Add a rule, or start from an example."
          }
        />
      ) : (
        list.map((rule) => {
          const last = lastTaskLabel(rule);
          return (
            <SettingsRow
              key={rule.id}
              title={
                <span className="flex min-w-0 items-center gap-2">
                  <span className="truncate">{rule.name}</span>
                  {rule.enabled ? null : (
                    <Badge variant="outline" size="sm">
                      Paused
                    </Badge>
                  )}
                </span>
              }
              description={[
                withZone(describeSchedule(rule.schedule), clock),
                rule.enabled ? `Next: ${nextDueLabel(rule, running, undefined, clock.timeZone)}` : null,
                last ? `Last: ${last}` : null,
                rule.flagSail ? "Flagged for Sail" : null,
              ]
                .filter(Boolean)
                .join(" · ")}
              control={
                <div className="flex items-center gap-1">
                  <Switch
                    aria-label={`${rule.enabled ? "Pause" : "Enable"} ${rule.name}`}
                    checked={rule.enabled}
                    disabled={update.isPending}
                    onCheckedChange={(enabled) => update.mutate({ id: rule.id, enabled })}
                  />
                  <IconAction label={`Edit ${rule.name}`} onClick={() => onEdit(rule.id)}>
                    <PencilIcon />
                  </IconAction>
                  <IconAction destructive label={`Delete ${rule.name}`} onClick={() => setDeleting(rule)}>
                    <Trash2Icon />
                  </IconAction>
                </div>
              }
            />
          );
        })
      )}
      {withAdd ? (
        <SettingsRow
          title="Add a rule"
          description={`Makes a task in ${project.title} on a schedule.`}
          control={
            <Button size="xs" variant="outline" onClick={() => onEdit("new")}>
              <PlusIcon />
              New rule
            </Button>
          }
        />
      ) : null}
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => !open && setDeleting(null)}
        title={`Delete ${deleting?.name ?? "rule"}?`}
        description="Tasks it already made stay."
        confirmLabel="Delete"
        onConfirm={() => deleting && remove.mutate(deleting.id)}
      />
    </>
  );
}

/**
 * The recurring rules, the Recurring tasks detail in Settings → Automations: every project's, a group each with its own
 * New rule, or with a project picked in the section's own picker only that project's, with example rules to start
 * from. The automation has no switch; each rule has its own.
 */
export function RecurringRulesByProject() {
  const board = useBoard().data;
  const projects = scopeProjects(board?.projects);
  // Not kept in the URL: the picker only narrows the list. An old link's `?project=` picks the first one.
  const linked = useScopeParam();
  const [picked, setPicked] = useState<string | null>(() => linked ?? null);
  const project = scopeProject(projects, picked);
  if (!board) return <SettingsNote>Loading projects...</SettingsNote>;
  if (projects.length === 0) return <SettingsNote>Add a project to give it recurring rules.</SettingsNote>;
  return (
    <>
      <div className="px-3 sm:px-4">
        <ProjectPicker project={project} projects={projects} onChange={setPicked} ariaLabel="Recurring tasks in" />
      </div>
      {project ? (
        <>
          <DetailSection title={project.title}>
            <ProjectRuleRows project={project} withAdd />
          </DetailSection>
          <RuleExamples project={project} />
        </>
      ) : (
        projects.map((p) => (
          <DetailSection key={p.id} title={p.title}>
            <ProjectRuleRows project={p} withAdd />
          </DetailSection>
        ))
      )}
    </>
  );
}

/** Example rules the project doesn't have yet. */
function RuleExamples({ project }: { project: Project }) {
  const clock = useBoardClock();
  const addSuggested = useCreateRecurringRule(project.id);
  const rules = useRecurringRules(project.id);
  const suggestions = remainingSuggestions(rules.data ?? []);
  if (suggestions.length === 0) return null;
  return (
    <DetailSection title="Examples" info="Each adds a rule to this project, which you can edit.">
      {suggestions.map((suggestion) => (
        <SettingsRow
          key={suggestion.id}
          title={suggestion.name}
          description={`${withZone(suggestion.summary, clock)}.`}
          control={
            <Button
              size="xs"
              variant="outline"
              disabled={addSuggested.isPending}
              onClick={() =>
                addSuggested.mutate({
                  name: suggestion.name,
                  ...suggestion.task,
                  schedule: anchorSchedule(suggestion.schedule, boardToday(clock)),
                })
              }
            >
              Add
            </Button>
          }
        />
      ))}
    </DetailSection>
  );
}

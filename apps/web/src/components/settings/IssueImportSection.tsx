import type { AppSettings } from "@repo/contracts";
import { operationTarget } from "~/components/models/operations.logic";
import { Switch } from "~/components/ui/switch";
import { useUpdateSettings } from "~/state/mutations";
import { BlurInput } from "./shell/BlurInput";
import { SettingsLink, SettingsRow, SettingsSection } from "./shell/settingsLayout";

/**
 * Importing a task from a ticket or a GitHub issue URL (docs/features/issue-import.md): an agent on one of the user's
 * machines fills in its title, description and labels. A GitHub issue runs on any connected machine; a ticket on the
 * one its ticket system names, through the MCP servers set up there.
 */
export function IssueImportSection({ settings }: { settings: AppSettings }) {
  const updateSettings = useUpdateSettings();
  return (
    <SettingsSection id="tasks.new-tasks.issue-import" title="Issue import">
      <SettingsRow
        id="tasks.new-tasks.import-enabled"
        title="Fill in imported tasks"
        description="An agent on one of your machines fills in a pasted ticket's or GitHub issue's title, description and labels."
        info={
          <>
            Paste a ticket key or URL of a <SettingsLink to="integrations.tickets.status">ticket system</SettingsLink>,
            or a GitHub issue or milestone URL, as a new task&apos;s title. A milestone becomes an epic of its open
            issues. The server reads a GitHub issue and any connected machine summarises it, on the model set for{" "}
            <SettingsLink to={operationTarget("issueImport")}>Issue import</SettingsLink>; with no machine connected it
            is imported as written. A ticket is read through your own MCP server on its ticket system&apos;s import
            machine, and waits while no machine can read it. Without this, a GitHub issue or milestone is imported as
            written and a ticket can&apos;t be imported.
          </>
        }
        control={
          <Switch
            aria-label="Fill in imported tasks"
            checked={settings.issueImportEnabled}
            onCheckedChange={(checked) => updateSettings.mutate({ issueImportEnabled: checked })}
          />
        }
      />
      {settings.issueImportEnabled ? (
        <SettingsRow
          id="tasks.new-tasks.import-budget"
          title="Budget per import"
          description="The most one import may spend, in US dollars."
          control={
            <BlurInput
              aria-label="Budget per import in US dollars"
              size="sm"
              className="sm:w-24"
              inputMode="decimal"
              value={String(settings.issueImportBudgetUsd)}
              onSave={(next) => {
                const amount = Number(next);
                if (Number.isFinite(amount) && amount > 0 && amount <= 100) {
                  updateSettings.mutate({ issueImportBudgetUsd: amount });
                }
              }}
            />
          }
        />
      ) : null}
    </SettingsSection>
  );
}

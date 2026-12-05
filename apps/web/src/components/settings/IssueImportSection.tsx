import type { AppSettings } from "@repo/contracts";
import { Switch } from "~/components/ui/switch";
import { useUpdateSettings } from "~/state/mutations";
import { BlurInput } from "./BlurInput";
import { OperationModelLink } from "./OperationModelLink";
import { SettingsLink, SettingsRow, SettingsSection } from "./settingsLayout";

/**
 * Importing a task from a ticket or a GitHub issue URL: a headless run fills in its title, description and labels. A
 * GitHub issue runs on Issue import's model; a ticket on the provider chosen for the user's own MCP servers.
 */
export function IssueImportSection({ settings }: { settings: AppSettings }) {
  const updateSettings = useUpdateSettings();
  return (
    <SettingsSection id="tasks.new-tasks.issue-import" title="Issue import">
      <SettingsRow
        id="tasks.new-tasks.import-enabled"
        title="Fill in imported tasks"
        description="An agent fills in a pasted ticket's or GitHub issue's title, description and labels."
        info={
          <>
            Paste a ticket key or URL of a <SettingsLink to="integrations.tickets.status">ticket system</SettingsLink>,
            or a GitHub issue or milestone URL, as a new task&apos;s title. A milestone becomes an epic of its open
            issues. It runs on the provider set for Issue import under{" "}
            <SettingsLink to="agents.operations">Agents › Operations</SettingsLink>; a ticket, read through your own MCP
            server, on the provider for <SettingsLink to="agents.providers.own-mcp">your own MCP servers</SettingsLink>.
            Without this, a GitHub issue or milestone is imported as written and a ticket can&apos;t be imported.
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
        <>
          <OperationModelLink ops={["issueImport"]} settings={settings} />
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
        </>
      ) : null}
    </SettingsSection>
  );
}

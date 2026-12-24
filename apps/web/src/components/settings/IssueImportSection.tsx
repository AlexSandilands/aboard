import type { AppSettings } from "@repo/contracts";
import { Switch } from "~/components/ui/switch";
import { useUpdateSettings } from "~/state/mutations";
import { OpModelRow } from "./OpModelRow";
import { SettingsRow, SettingsSection } from "./shell/settingsLayout";

/**
 * Importing a task from a ticket or a GitHub issue URL (docs/features/issue-import.md): an agent on one of the user's
 * machines fills in its title, description and labels. A GitHub issue runs on any connected machine; a ticket on the
 * one its tracker names, through the MCP servers set up there.
 */
export function IssueImportSection({ settings }: { settings: AppSettings }) {
  const updateSettings = useUpdateSettings();
  return (
    <SettingsSection id="tasks.new-tasks.issue-import" title="Importing issues">
      <SettingsRow
        id="tasks.new-tasks.import-enabled"
        title="Fill in imported tasks"
        description="Paste an issue's address as a new task, and an agent writes its title, description and labels."
        info="Works for GitHub issues, milestones (which become epics) and the issue trackers above. With this off, a GitHub issue comes in as written and a tracker's can't be imported."
        control={
          <Switch
            aria-label="Fill in imported tasks"
            checked={settings.issueImportEnabled}
            onCheckedChange={(checked) => updateSettings.mutate({ issueImportEnabled: checked })}
          />
        }
      />
      {settings.issueImportEnabled ? <OpModelRow op="issueImport" title="Model" /> : null}
    </SettingsSection>
  );
}

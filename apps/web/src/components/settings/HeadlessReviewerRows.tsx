import type { AppSettings } from "@repo/contracts";
import { Switch } from "~/components/ui/switch";
import { useUpdateSettings } from "~/state/mutations";
import { SettingsLink, SettingsRow } from "./shell/settingsLayout";

/**
 * The board's own reviewer: a fallback for rounds no agent picks up (a card dragged to Review by hand, or an agent
 * that stopped early). It runs headless and read-only in the task's worktree on the machine the task runs on, on the
 * provider the Board reviewer operation resolves to.
 */
export function HeadlessReviewerRows({ settings }: { settings: AppSettings }) {
  const updateSettings = useUpdateSettings();
  return (
    <SettingsRow
      id="tasks.review.board-reviewer"
      title="Board reviewer"
      description="When no agent reviews a round, the board runs one headless and read-only."
      info={
        <>
          It runs after a T3 thread was nudged, if there is one, in the task&apos;s worktree on the machine the task
          runs on, with the provider set for Board reviewer under{" "}
          <SettingsLink to="agents.operations">Models › Operations</SettingsLink>.
        </>
      }
      control={
        <Switch
          aria-label="Board reviewer"
          checked={settings.headlessReviewEnabled}
          onCheckedChange={(checked) => updateSettings.mutate({ headlessReviewEnabled: checked })}
        />
      }
    />
  );
}

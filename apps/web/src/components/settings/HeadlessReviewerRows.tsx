import type { AppSettings } from "@repo/contracts";
import { Switch } from "~/components/ui/switch";
import { useUpdateSettings } from "~/state/mutations";
import { OpModelRow } from "./OpModelRow";
import { SettingsRow } from "./shell/settingsLayout";

/**
 * The board's own reviewer: a fallback for rounds no agent picks up (a card dragged to Review by hand, or an agent
 * that stopped early). It runs headless and read-only in the task's worktree on the machine the task runs on, on the
 * provider its model resolves to.
 */
export function HeadlessReviewerRows({ settings }: { settings: AppSettings }) {
  const updateSettings = useUpdateSettings();
  return (
    <>
      <SettingsRow
        id="tasks.review.board-reviewer"
        title="Backup reviewer"
        description="If no agent reviews a round, one is started just for that. It can only read."
        info="It starts after the task's T3 thread was nudged, if there is one, in the task's worktree on the machine the task runs on."
        control={
          <Switch
            aria-label="Backup reviewer"
            checked={settings.headlessReviewEnabled}
            onCheckedChange={(checked) => updateSettings.mutate({ headlessReviewEnabled: checked })}
          />
        }
      />
      {settings.headlessReviewEnabled ? <OpModelRow op="boardReviewer" title="Backup reviewer model" /> : null}
    </>
  );
}

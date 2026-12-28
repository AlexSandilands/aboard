import { EditingControls } from "~/components/layout/OfflineBanner";
import { StatusDot } from "~/components/settings/shell/settingsLayout";
import type { SettingsPageId } from "~/components/settings/shell/settingsNav.logic";
import { Button } from "~/components/ui/button";
import { GUIDE_STEPS, SETUP_ITEMS } from "./setup.logic";
import { useOpenGuide, useSetup, useSilence } from "./useSetupGuide";

/**
 * What a settings page lacks, at its top, with the guide's one step for it. Not on Backups, which has no step: its
 * "Nothing is backed up" row says it.
 */
export function NotSetUp({ page }: { page: SettingsPageId }) {
  const setup = useSetup();
  const open = useOpenGuide();
  const silence = useSilence();
  const step = GUIDE_STEPS.find((id) => SETUP_ITEMS[id].page === page && setup?.missing.includes(id));
  if (!setup || !step) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border border-warning/32 bg-warning/6 px-3 py-2.5 sm:px-4">
      <p className="flex min-w-0 flex-1 basis-64 items-baseline gap-2 text-sm">
        <StatusDot tone="warning" label="" className="translate-y-px" />
        <span>
          <span className="font-medium">Not set up yet.</span>{" "}
          <span className="text-muted-foreground">{SETUP_ITEMS[step].without(setup.guide.path)}</span>
        </span>
      </p>
      <EditingControls needsManage>
        <span className="flex gap-1.5">
          <Button size="sm" variant="ghost-muted" onClick={() => silence(step)}>
            Don&apos;t remind me
          </Button>
          <Button size="sm" variant="outline" onClick={() => void open(step, { from: ["settings"] })}>
            Set up
          </Button>
        </span>
      </EditingControls>
    </div>
  );
}

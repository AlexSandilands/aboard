import { SettingsRow, SettingsSection } from "~/components/settings/shell/settingsLayout";
import { Button } from "~/components/ui/button";
import { guideRow, PATH_NAMES } from "./setup.logic";
import { useOpenGuide, useResumeGuide, useSetup } from "./useSetupGuide";

/** Settings › General › Setup: the guide, to go on with or run again, and who starts the agents, to change. */
export function SetupSection() {
  const setup = useSetup();
  const open = useOpenGuide();
  const resume = useResumeGuide();
  if (!setup) return null;
  const { guide, status } = setup;
  const { button, text } = guideRow(guide, status);
  return (
    <SettingsSection id="board.setup" title="Setup">
      <SettingsRow
        id="board.setup.guide"
        title="Setup guide"
        description={text}
        control={
          <Button size="sm" variant="outline" onClick={() => void resume(setup)}>
            {button}
          </Button>
        }
      />
      {guide.path ? (
        <SettingsRow
          id="board.setup.path"
          title={PATH_NAMES[guide.path]}
          description="How you use the board. Changing it asks only for what is missing."
          control={
            <Button size="sm" variant="ghost-muted" className="max-sm:-ms-2.5" onClick={() => void open("choose")}>
              Change
            </Button>
          }
        />
      ) : null}
    </SettingsSection>
  );
}

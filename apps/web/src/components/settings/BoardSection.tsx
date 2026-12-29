import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "~/components/ui/select";
import { Switch } from "~/components/ui/switch";
import { DEFAULT_PINNED_LANE_HEIGHT, PINNED_LANE_HEIGHTS, type PinnedLaneHeight } from "~/state/boardView.logic";
import { useAppearance, useBoardView } from "~/state/ui";
import { SettingsRow, SettingsSection } from "./shell/settingsLayout";

/** Settings › General › Board: how the board itself behaves, kept in this browser. */
export function BoardSection() {
  return (
    <SettingsSection id="board.view.settings" title="Board">
      <ScrollToTaskRow />
      <MergeOnCardsRow />
      <PinnedLaneHeightRow />
    </SettingsSection>
  );
}

function ScrollToTaskRow() {
  const scroll = useAppearance((s) => s.scrollToTask);
  const setScroll = useAppearance((s) => s.setScrollToTask);
  return (
    <SettingsRow
      id="board.appearance.scroll-to-task"
      title="Scroll to a task when opening it"
      description="Slide the board to the card. Off, only the panel opens."
      control={<Switch checked={scroll} onCheckedChange={setScroll} aria-label="Scroll to a task when opening it" />}
    />
  );
}

function MergeOnCardsRow() {
  const shown = useAppearance((s) => s.mergeOnCards);
  const setShown = useAppearance((s) => s.setMergeOnCards);
  return (
    <SettingsRow
      id="board.appearance.merge-on-cards"
      title="Merge button on cards"
      description="Merge a pull request from its card in Review. Off, you merge it in the task."
      control={<Switch checked={shown} onCheckedChange={setShown} aria-label="Merge button on cards" />}
    />
  );
}

function PinnedLaneHeightRow() {
  const height = useBoardView((s) => s.pinnedLaneHeight);
  const setHeight = useBoardView((s) => s.setPinnedLaneHeight);
  // A stored value that isn't a size reads as the default, as the lane itself does.
  const shown = Object.hasOwn(PINNED_LANE_HEIGHTS, height) ? height : DEFAULT_PINNED_LANE_HEIGHT;
  return (
    <SettingsRow
      id="board.appearance.pinned-lane-height"
      title="Pinned lane height"
      description="The most of the window the priority lane takes while pinned and scrolled."
      control={
        <Select
          value={shown}
          onValueChange={(next) => {
            if (next) setHeight(next);
          }}
        >
          <SelectTrigger size="sm" className="w-36 shrink-0" aria-label="Pinned lane height">
            <SelectValue>{PINNED_LANE_HEIGHTS[shown].label}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {(Object.keys(PINNED_LANE_HEIGHTS) as PinnedLaneHeight[]).map((key) => (
              <SelectItem hideIndicator key={key} value={key}>
                {PINNED_LANE_HEIGHTS[key].label} ({PINNED_LANE_HEIGHTS[key].vh}% of the window)
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

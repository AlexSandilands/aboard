import { Columns3Icon, ListIcon } from "lucide-react";
import { Button } from "~/components/ui/button";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { useListView } from "~/state/ui";
import { useTasksView } from "./useTasksView";

/** List or Board, in a computer's top bar. */
export function ViewSwitch() {
  const view = useTasksView();
  const setView = useListView((s) => s.setView);
  return (
    <ToggleGroup
      aria-label="Show tasks as"
      value={[view]}
      onValueChange={(next) => {
        // Pressing the one that is on would leave none on.
        const picked = next[0];
        if (picked === "list" || picked === "board") setView(picked);
      }}
    >
      <Toggle value="list" aria-label="List">
        <ListIcon />
        <span className="@max-3xl/topbar:sr-only">List</span>
      </Toggle>
      <Toggle value="board" aria-label="Board">
        <Columns3Icon />
        <span className="@max-3xl/topbar:sr-only">Board</span>
      </Toggle>
    </ToggleGroup>
  );
}

/** The same on a phone, where there is room for one button: it goes to the other view. */
export function ViewSwitchButton() {
  const view = useTasksView();
  const setView = useListView((s) => s.setView);
  const other = view === "list" ? "board" : "list";
  return (
    <Button variant="ghost-muted" size="icon" aria-label={`Show as a ${other}`} onClick={() => setView(other)}>
      {other === "board" ? <Columns3Icon /> : <ListIcon />}
    </Button>
  );
}

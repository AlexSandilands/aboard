import { Button } from "~/components/ui/button";
import { useDialogs } from "~/state/ui";

/** Opens "Start these tasks?", which lists the task with the others that wait for a yes (ADR 0053). */
export function ShowWaitingButton() {
  return (
    <Button size="xs" variant="outline" onClick={() => useDialogs.getState().openStartTasks()}>
      Show tasks waiting to start
    </Button>
  );
}

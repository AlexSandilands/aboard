import { WindowLoadFailed } from "~/components/layout/WindowLoadFailed";
import { useWindowScript } from "~/hooks/useWindowScript";
import { windowScript } from "~/lib/windowScript.logic";
import { useDialogs } from "~/state/ui";

const dialogScript = windowScript(() => import("./PlanTasksDialog"));

/** Holds "Plan tasks…", whose script, with the planning prompt's text, loads when it is first opened. */
export function PlanTasksHost() {
  const open = useDialogs((s) => s.planPicker !== null);
  const close = useDialogs((s) => s.closePlanPicker);
  const { script, failed, retrying, retry } = useWindowScript(open, dialogScript);
  if (script) return <script.PlanTasksDialog />;
  return (
    <WindowLoadFailed open={open && failed} title="Plan tasks" retrying={retrying} onRetry={retry} onClose={close} />
  );
}

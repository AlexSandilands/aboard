import { WindowLoadFailed } from "~/components/layout/WindowLoadFailed";
import { useWindowScript } from "~/hooks/useWindowScript";
import { useDialogs } from "~/state/ui";

const loadDialog = () => import("./PlanTasksDialog");

/** Holds "Plan tasks…", whose script, with the planning prompt's text, loads when it is first opened. */
export function PlanTasksHost() {
  const open = useDialogs((s) => s.planPicker !== null);
  const close = useDialogs((s) => s.closePlanPicker);
  const { script, failed, retry } = useWindowScript(open, loadDialog);
  if (script) return <script.PlanTasksDialog />;
  return <WindowLoadFailed open={open && failed} title="Plan tasks" onRetry={retry} onClose={close} />;
}

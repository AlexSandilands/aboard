import { useRouter } from "@tanstack/react-router";
import { useEffect } from "react";
import { LoadFailed } from "~/components/layout/LoadFailed";
import { Dialog, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "~/components/ui/dialog";
import { useWindowScript } from "~/hooks/useWindowScript";
import { windowScript } from "~/lib/windowScript.logic";
import { useRunsWindow } from "~/state/runsWindow";

const historyScript = windowScript(() => import("./RunHistory"));

/** The run history over whatever is open, from Sail's status line or an automation's All runs. Mounted once. */
export function RunsWindow() {
  const { open, automation, search, setAutomation, setSearch, close } = useRunsWindow();
  const { script, failed, retrying, retry } = useWindowScript(open, historyScript);
  const RunHistory = script?.RunHistory;
  const router = useRouter();
  // A link in it goes somewhere else, so the window gets out of the way.
  useEffect(
    () => router.subscribe("onBeforeNavigate", (event) => event.hrefChanged && useRunsWindow.getState().close()),
    [router],
  );
  return (
    <Dialog open={open} onOpenChange={(next) => !next && close()}>
      {/* Only with something in it: the popup gives the focus to its first field as it opens. */}
      {RunHistory || failed ? (
        <DialogPopup className="h-[52rem] max-w-5xl">
          <DialogHeader>
            <DialogTitle>Runs</DialogTitle>
          </DialogHeader>
          <DialogPanel className="px-3 sm:px-2">
            {RunHistory ? (
              <RunHistory
                key={automation}
                automation={automation}
                search={search}
                onSearch={setSearch}
                onAutomation={setAutomation}
              />
            ) : (
              <LoadFailed title="Couldn't load the runs" retrying={retrying} onRetry={retry} />
            )}
          </DialogPanel>
        </DialogPopup>
      ) : null}
    </Dialog>
  );
}

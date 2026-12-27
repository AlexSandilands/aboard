import { useRouter } from "@tanstack/react-router";
import { lazy, Suspense, useEffect } from "react";
import { Dialog, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "~/components/ui/dialog";
import { useRunsWindow } from "~/state/runsWindow";

const RunHistory = lazy(() => import("./RunHistory").then((module) => ({ default: module.RunHistory })));

/** The run history over whatever is open, from Sail's status line or an automation's All runs. Mounted once. */
export function RunsWindow() {
  const { open, automation, search, setAutomation, setSearch, close } = useRunsWindow();
  const router = useRouter();
  // A link in it goes somewhere else, so the window gets out of the way.
  useEffect(
    () => router.subscribe("onBeforeNavigate", (event) => event.hrefChanged && useRunsWindow.getState().close()),
    [router],
  );
  return (
    <Dialog open={open} onOpenChange={(next) => !next && close()}>
      {/* Around the popup, not in it: the popup gives the focus to its first field as it opens, so the field has to be there. */}
      <Suspense fallback={null}>
        <DialogPopup className="h-[52rem] max-w-5xl">
          <DialogHeader>
            <DialogTitle>Runs</DialogTitle>
          </DialogHeader>
          <DialogPanel className="px-3 sm:px-2">
            <RunHistory
              key={automation}
              automation={automation}
              search={search}
              onSearch={setSearch}
              onAutomation={setAutomation}
            />
          </DialogPanel>
        </DialogPopup>
      </Suspense>
    </Dialog>
  );
}

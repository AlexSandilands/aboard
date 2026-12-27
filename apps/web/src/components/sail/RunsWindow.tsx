import { useRouter } from "@tanstack/react-router";
import { RefreshCwIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "~/components/ui/button";
import { Dialog, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "~/components/ui/dialog";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "~/components/ui/empty";
import { useRunsWindow } from "~/state/runsWindow";
import type * as RunHistoryModule from "./RunHistory";

/** The run history's script, once the window has opened. Not `React.lazy`, which remembers a failed load for good. */
function useRunHistory(open: boolean) {
  const [loaded, setLoaded] = useState<typeof RunHistoryModule | null>(null);
  const [failed, setFailed] = useState(false);
  const wanted = open && !loaded && !failed;
  useEffect(() => {
    if (wanted) void import("./RunHistory").then(setLoaded, () => setFailed(true));
  }, [wanted]);
  return { RunHistory: loaded?.RunHistory, failed, retry: () => setFailed(false) };
}

/** The run history over whatever is open, from Sail's status line or an automation's All runs. Mounted once. */
export function RunsWindow() {
  const { open, automation, search, setAutomation, setSearch, close } = useRunsWindow();
  const { RunHistory, failed, retry } = useRunHistory(open);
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
              <Empty>
                <EmptyHeader>
                  <EmptyTitle>Couldn't load the runs</EmptyTitle>
                  <EmptyDescription>If it keeps failing, reload the page.</EmptyDescription>
                </EmptyHeader>
                <EmptyContent>
                  <Button variant="outline" size="sm" onClick={retry}>
                    <RefreshCwIcon />
                    Try again
                  </Button>
                </EmptyContent>
              </Empty>
            )}
          </DialogPanel>
        </DialogPopup>
      ) : null}
    </Dialog>
  );
}

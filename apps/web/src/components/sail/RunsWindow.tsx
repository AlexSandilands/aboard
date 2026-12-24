import { useNavigate, useParams, useRouter, useSearch } from "@tanstack/react-router";
import { useEffect } from "react";
import { Dialog, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "~/components/ui/dialog";
import { useRunsWindow } from "~/state/runsWindow";
import { RunHistory } from "./RunHistory";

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
    </Dialog>
  );
}

/**
 * Route component for `/settings/automations/runs/$automation`, where the run history was a page: opens the window over
 * the Automations page, with the link's filters.
 */
export function OpenRunsWindow() {
  const { automation } = useParams({ from: "/_app/settings/automations/runs/$automation" });
  const search = useSearch({ from: "/_app/settings/automations/runs/$automation" });
  const navigate = useNavigate();
  useEffect(() => {
    // After the move, which would close a window already open.
    void navigate({ to: "/settings/$page", params: { page: "automations" }, search: {}, replace: true }).then(() =>
      useRunsWindow.getState().show(automation, search),
    );
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- once, for the link that opened it
  }, []);
  return null;
}

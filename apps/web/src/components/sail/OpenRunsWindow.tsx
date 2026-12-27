import { useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { useEffect } from "react";
import { useRunsWindow } from "~/state/runsWindow";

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

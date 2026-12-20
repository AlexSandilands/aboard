import { type AppSettings, type FillTimeZoneResult, localTimeZone } from "@repo/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useEffectEvent } from "react";
import { toastManager } from "~/components/ui/toast";
import { api } from "~/lib/api";
import { useBoards } from "~/state/boards";
import { currentBoardTakesWrites } from "~/state/connection.logic";
import { queryKeys, useSettingsSelect } from "~/state/queries";
import { withPendingSettingsWrites } from "~/state/settingsWrites";
import { useOpenSettings } from "./shell/settingsNavigation";

/** One offer per page: a server that refuses this browser's zone would refuse it again. */
let offered = false;

const isUnset = (settings: AppSettings): boolean => settings.timeZone === null;

/**
 * Gives the board this browser's time zone while it has none, and says so once. The server only takes it
 * while the setting is empty, so of two browsers the first one's stays, and only that one shows the notice.
 */
export function useFillTimeZone(): void {
  const queryClient = useQueryClient();
  const openSettings = useOpenSettings();
  const unset = useSettingsSelect(isUnset) === true;
  // An archived or failed board refuses every write: wait for the boards list to say this one is open.
  const writable = currentBoardTakesWrites(useBoards().data);

  const offer = useEffectEvent(async () => {
    const body = { timeZone: localTimeZone() };
    const { filled, settings } = await api<FillTimeZoneResult>("/api/settings/time-zone", { method: "POST", body });
    queryClient.setQueryData(queryKeys.settings, withPendingSettingsWrites(queryClient, settings));
    if (!filled) return;
    const toastId = toastManager.add({
      type: "info",
      title: `Time zone set to ${settings.timeZone}`,
      description: "Taken from this browser, for every board's schedules and recurring tasks.",
      actionProps: {
        children: "Change",
        onClick: () => {
          toastManager.close(toastId);
          openSettings("board.time-zone");
        },
      },
    });
  });

  useEffect(() => {
    if (!unset || !writable || offered) return;
    offered = true;
    // Left unset, the board goes by its host's clock, as before; the setting still offers this browser's.
    offer().catch(() => undefined);
  }, [unset, writable]);
}

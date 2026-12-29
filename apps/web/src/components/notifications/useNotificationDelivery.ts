import { useEffect, useEffectEvent, useRef } from "react";
import { useOpenTask } from "~/components/board/boardNavigation";
import { useOpenSettings } from "~/components/settings/shell/settingsNavigation";
import { onBoardFound } from "~/lib/boardAddress";
import { desktopBridge } from "~/lib/desktopBridge";
import { useMarkNotificationRead } from "~/state/mutations";
import { useNotifications, useSessionInfo } from "~/state/queries";
import { showUnreadCount } from "./badge";
import { askPopup, newAsks, poppedUp } from "./notifications.logic";
import { deliverNotification, setNotificationOpener, startTabCoordination, type OpenNotification } from "./delivery";
import { useShowNotification } from "./useShowNotification";

/**
 * Mount once with the board. Opens the task when a popup is clicked, and keeps the unread count on the taskbar and
 * tray (desktop) or the tab's favicon (browser). A notification's popup comes from useBoardEvents; an ask to manage Cortex
 * is the server's and not a board's, so its popup comes from here, once the session names it.
 */
export function useNotificationDelivery() {
  const openTask = useOpenTask();
  const openSettings = useOpenSettings();
  const markRead = useMarkNotificationRead();
  const show = useShowNotification();
  const list = useNotifications().data;
  const inbox = list?.unread;
  const asks = useSessionInfo().data?.asks;
  // An ask to manage Cortex counts until it is answered, as in the bell.
  const unread = inbox === undefined ? undefined : inbox + (asks?.length ?? 0);

  const openSettingsAt = useEffectEvent((target: string) => openSettings(target, { highlight: true }));
  const open: OpenNotification = useEffectEvent(({ id, taskId, settingsTarget }) => {
    // The shell's own notifications (an update) and an ask to manage Cortex open Settings; neither is in the inbox, so
    // there is nothing to mark.
    if (settingsTarget) return openSettingsAt(settingsTarget);
    if (taskId) {
      markRead.mutate(id);
      return void openTask(taskId);
    }
    // A pop-up carries no kind (an older desktop shell would drop it), so what it is about is looked up.
    void poppedUp(id, list?.items, markRead.mutateAsync(id)).then((found) => found && show(found));
  });

  useEffect(() => {
    let stop = startTabCoordination();
    // With the tabs of the same board, by its id.
    const stopWaiting = onBoardFound(() => {
      stop();
      stop = startTabCoordination();
    });
    return () => {
      stopWaiting();
      stop();
    };
  }, []);
  useEffect(() => {
    setNotificationOpener((n) => open(n));
    const unsubscribe = desktopBridge()?.onNotificationClick((n) => open(n));
    return () => {
      setNotificationOpener(null);
      unsubscribe?.();
    };
  }, []);
  const knownAsks = useRef<ReadonlySet<string> | null>(null);
  useEffect(() => {
    if (!asks) return;
    const { fresh, known } = newAsks(knownAsks.current, asks);
    knownAsks.current = known;
    for (const ask of fresh) deliverNotification(askPopup(ask));
  }, [asks]);
  useEffect(() => {
    // Wait for the first answer: a badge cleared before the count arrives would flash.
    if (unread !== undefined) showUnreadCount(unread);
  }, [unread]);
}

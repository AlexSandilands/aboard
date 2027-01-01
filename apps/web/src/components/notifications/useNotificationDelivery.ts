import { useEffect, useEffectEvent, useRef } from "react";
import { commandAskPopup, newCommandAsks, popupAsk } from "~/components/commands/commandAsks.logic";
import { useOpenTask } from "~/components/board/boardNavigation";
import { useOpenSettings } from "~/components/settings/shell/settingsNavigation";
import { desktopBridge } from "~/lib/desktopBridge";
import { useMarkNotificationRead } from "~/state/mutations";
import { caughtUp } from "~/state/hiddenPage";
import { useNotifications, useSessionInfo } from "~/state/queries";
import { useDialogs } from "~/state/ui";
import { showUnreadCount } from "./badge";
import { askPopup, newAsks, poppedUp } from "./notifications.logic";
import { deliverNotification, setNotificationOpener, startTabCoordination, type OpenNotification } from "./delivery";
import { useShowNotification } from "./useShowNotification";
import type { SettingsTarget } from "~/components/settings/shell/settingsIndex.logic";

/**
 * Mount once with the board. Opens the task when a popup is clicked, and keeps the unread count on the taskbar and
 * tray (desktop) or the tab's favicon (browser). A notification's popup comes from useBoardEvents; an ask to manage Cortex
 * and a command that waits for a yes are the server's and not a board's, so their popups come from here, once the session
 * names them.
 */
export function useNotificationDelivery() {
  const openTask = useOpenTask();
  const openSettings = useOpenSettings();
  const markRead = useMarkNotificationRead();
  const show = useShowNotification();
  const list = useNotifications().data;
  const inbox = list?.unread;
  const session = useSessionInfo().data;
  const asks = session?.asks;
  const commandAsks = session?.commandAsks;
  // What asks for a yes counts until it is answered, as in the bell.
  const unread = inbox === undefined ? undefined : inbox + (asks?.length ?? 0) + (commandAsks?.length ?? 0);

  const openSettingsAt = useEffectEvent((target: string) =>
    // Only text comes back with a click on a pop-up.
    openSettings(target as SettingsTarget, { highlight: true }),
  );
  const open: OpenNotification = useEffectEvent(({ id, taskId, settingsTarget }) => {
    // The shell's own notifications (an update) and an ask to manage Cortex open Settings; neither is in the inbox, so
    // there is nothing to mark.
    if (settingsTarget) return openSettingsAt(settingsTarget);
    const command = popupAsk(id);
    // A click can come before the page counts as shown, and the session is read again as it does.
    if (command) return void caughtUp().then(() => useDialogs.getState().openCommandAsk(command));
    if (taskId) {
      markRead.mutate(id);
      return void openTask(taskId);
    }
    // A pop-up carries no kind (an older desktop shell would drop it), so what it is about is looked up.
    void poppedUp(id, list?.items, markRead.mutateAsync(id)).then((found) => found && show(found));
  });

  useEffect(() => startTabCoordination(), []);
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
  const knownCommandAsks = useRef<ReadonlySet<string> | null>(null);
  useEffect(() => {
    if (!commandAsks) return;
    const { fresh, known } = newCommandAsks(knownCommandAsks.current, commandAsks);
    knownCommandAsks.current = known;
    for (const ask of fresh) deliverNotification(commandAskPopup(ask));
  }, [commandAsks]);
  useEffect(() => {
    // Wait for the first answer: a badge cleared before the count arrives would flash.
    if (unread !== undefined) showUnreadCount(unread);
  }, [unread]);
}

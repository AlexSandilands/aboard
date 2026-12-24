import { NOTIFICATION_SWITCHES, type AppSettings } from "@repo/contracts";
import { useEffect, useState } from "react";
import { SettingsRow, SettingsSection } from "~/components/settings/shell/settingsLayout";
import { Switch } from "~/components/ui/switch";
import { desktopBridge } from "~/lib/desktopBridge";
import { useUpdateSettings } from "~/state/mutations";
import { useNotificationPrefs } from "~/state/notificationPrefs";
import { popupPermission } from "./delivery";
import { popupsView } from "./notifications.logic";

/** Settings → General → Notifications: pop-ups on this device, and which groups of events are told about at all. */
export function NotificationsSection({ settings }: { settings: AppSettings }) {
  const update = useUpdateSettings();
  const { switches } = settings.notifications;
  return (
    <SettingsSection id="board.notifications.settings" title="Notifications">
      <PopupsRow />
      {NOTIFICATION_SWITCHES.map(({ id, label, description }) => (
        <SettingsRow
          key={id}
          id={`board.notifications.group-${id}`}
          title={label}
          description={description}
          control={
            <Switch
              aria-label={label}
              checked={switches[id]}
              onCheckedChange={(checked) => update.mutate({ notifications: { switches: { [id]: checked } } })}
            />
          }
        />
      ))}
    </SettingsSection>
  );
}

/** The browser's permission, followed as the user changes it in the browser's own settings. */
function usePopupPermission() {
  const [permission, setPermission] = useState(popupPermission);
  useEffect(() => {
    let status: PermissionStatus | null = null;
    let live = true;
    const read = () => setPermission(popupPermission());
    const follow = async () => {
      try {
        const found = await navigator.permissions?.query({ name: "notifications" });
        if (!live || !found) return;
        status = found;
        status.addEventListener("change", read);
      } catch {
        // A browser that can't be asked about this permission: what it said when the page opened stands.
      }
    };
    void follow();
    return () => {
      live = false;
      status?.removeEventListener("change", read);
    };
  }, []);
  return [permission, setPermission] as const;
}

function PopupsRow() {
  const popups = useNotificationPrefs((s) => s.popups);
  const setPopups = useNotificationPrefs((s) => s.setPopups);
  const [permission, setPermission] = usePopupPermission();
  const desktop = desktopBridge() !== null;
  const view = popupsView({ desktop, permission, popups });
  const change = (on: boolean) => {
    setPopups(on);
    if (on && view.asks) void Notification.requestPermission().then(setPermission);
  };
  return (
    <SettingsRow
      id="board.notifications.popups"
      title={desktop ? "Pop-ups on this computer" : "Pop-ups in this browser"}
      description="When the board isn't in front of you. Everything is behind the bell either way."
      status={view.note}
      control={<Switch aria-label="Pop-ups" checked={view.on} disabled={view.disabled} onCheckedChange={change} />}
    />
  );
}

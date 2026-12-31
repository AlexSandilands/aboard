// Keep this computer connected when the app is closed, in the desktop app (docs/features/desktop.md#when-the-app-is-closed).
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { IS_MAC } from "~/components/layout/keyboard";
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { Switch } from "~/components/ui/switch";
import { desktopBridge } from "~/lib/desktopBridge";
import { DetailSection } from "../agents/SplitCard";
import { Callout } from "../fleet/parts";
import { CommandSnippet, SettingsRow } from "../shell/settingsLayout";
import { keepConnectedBridgeOf, keepConnectedView } from "./keepConnected.logic";

const KEY = ["desktop", "keep-connected"] as const;
/** How often the app is asked: while something changes, and otherwise, as its own dialog or a terminal may change it. */
const CHANGING_MS = 1_000;
const LOOK_MS = 3_000;
const TITLE = "Keep this computer connected when the app is closed";

/**
 * Not among the machine's other settings, which are the board's: this is the app's, and goes on being answered while
 * Cortex itself restarts.
 */
export function KeepConnectedSection() {
  const bridge = keepConnectedBridgeOf(desktopBridge());
  const queryClient = useQueryClient();
  const { data } = useQuery({
    queryKey: KEY,
    queryFn: () => bridge!.read(),
    enabled: bridge !== null,
    refetchInterval: ({ state }) => (state.data?.change ? CHANGING_MS : LOOK_MS),
  });
  if (!bridge || !data) return null;
  const view = keepConnectedView(data, IS_MAC);
  const tell = (what: () => void) => {
    what();
    void queryClient.invalidateQueries({ queryKey: KEY });
  };
  return (
    <DetailSection title="This computer">
      <SettingsRow
        title={TITLE}
        description={view.description}
        status={
          view.refusal ??
          (view.lingerCommand ? (
            <span className="block space-y-1.5">
              <span className="block">
                It stays connected until you log out. To keep it on after that too, run this once:
              </span>
              <CommandSnippet command={view.lingerCommand} />
            </span>
          ) : null)
        }
        control={
          <Switch
            aria-label={TITLE}
            checked={view.checked}
            disabled={view.disabled}
            onCheckedChange={(on) => tell(() => bridge.set(on))}
          />
        }
      >
        {view.progress ? (
          <div className="mt-3 flex max-w-2xl flex-col gap-2 rounded-lg bg-info/8 px-3 py-2.5 text-sm dark:bg-info/16">
            <div className="flex items-center gap-2" role="status">
              <Spinner size="xs" />
              <p className="font-medium">{view.progress.title}</p>
            </div>
            <p className="text-xs text-muted-foreground">{view.progress.text}</p>
            {view.progress.canCancel ? (
              <Button size="sm" variant="outline" className="self-start" onClick={() => tell(bridge.cancel)}>
                Cancel
              </Button>
            ) : null}
          </div>
        ) : view.failed ? (
          <div className="mt-3 max-w-2xl" role="alert">
            <Callout tone="error">
              <p>{view.failed.title}</p>
              <p className="text-xs break-words">{view.failed.text}</p>
            </Callout>
          </div>
        ) : null}
      </SettingsRow>
    </DetailSection>
  );
}

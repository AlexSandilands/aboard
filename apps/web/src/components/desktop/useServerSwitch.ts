import { DesktopFollowResult, DesktopServerChoice } from "@repo/contracts";
import { useMutation, useQuery } from "@tanstack/react-query";
import { toastManager } from "~/components/ui/toast";
import { desktopBridge } from "~/lib/desktopBridge";
import { serverSwitchBridgeOf } from "./serverSwitch.logic";

/** What the desktop app offers about which server it shows; null in a browser, an older app, and until it answered. */
export function useServerChoice(): DesktopServerChoice | null {
  const bridge = serverSwitchBridgeOf(desktopBridge());
  const { data } = useQuery({
    queryKey: ["desktop", "server-choice"],
    queryFn: async () => DesktopServerChoice.safeParse(await bridge!.getServerChoice()).data ?? null,
    enabled: bridge !== null,
    // Another choice of server loads the page again.
    staleTime: Infinity,
  });
  return data ?? null;
}

/** Shows the app's own page that asks where the server runs. */
export const chooseServer = (): void => serverSwitchBridgeOf(desktopBridge())?.chooseServer();

/** Asks the app to switch to the address its server moved to. It replaces this page when it does. */
export function useFollowMovedServer() {
  return useMutation({
    mutationFn: async (address: string) => {
      const answer = await serverSwitchBridgeOf(desktopBridge())?.followMovedServer(address);
      const result = DesktopFollowResult.safeParse(answer);
      if (!result.success) throw new Error("The app gave no answer this page knows. Try updating the app.");
      if (result.data.outcome === "failed") throw new Error(result.data.error);
    },
    // Between the app and this page: it has nothing to do with whether the server can be reached.
    networkMode: "always",
    onError: (error) =>
      toastManager.add({ type: "error", title: "Couldn't switch this app", description: error.message }),
  });
}

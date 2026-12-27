import { JOIN_CODES_PATH, SERVER_LAUNCHER_NAME, type FleetResponse, type NewJoinCode } from "@repo/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { LaptopIcon } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { api } from "~/lib/api";
import { desktopBridge } from "~/lib/desktopBridge";
import { useReadOnly } from "~/state/connection";
import { useFleet } from "~/state/fleet";
import { pageHidden } from "~/state/hiddenPage";
import { queryKeys } from "~/state/queries";
import { PageLine } from "../cortex/PageLine";
import { CommandSnippet } from "../shell/settingsLayout";
import { thisComputerBridgeOf, thisComputerView } from "./thisComputer.logic";

/** How often the line looks again while this computer is joining. */
const FOLLOW_MS = 2_000;
const THIS_COMPUTER_KEY = ["desktop", "this-computer"] as const;

/**
 * This computer's runner's install id, in the desktop app (`Machine.instanceId` of the machine that is this computer);
 * null in a browser, or while the app hasn't said.
 */
export function useThisComputerInstanceId(): string | null {
  const bridge = thisComputerBridgeOf(desktopBridge());
  const computer = useQuery({ queryKey: THIS_COMPUTER_KEY, queryFn: () => bridge!.read(), enabled: bridge !== null });
  return computer.data?.instanceId ?? null;
}

/** Whether the Cortex page has the line about this computer: in the desktop app, until it is one of the machines. */
export function useThisComputerLineShown(enabled: boolean): boolean {
  const bridge = thisComputerBridgeOf(desktopBridge());
  const fleet = useFleet(enabled && bridge !== null).data;
  const computer = useQuery({
    queryKey: THIS_COMPUTER_KEY,
    queryFn: () => bridge!.read(),
    enabled: enabled && bridge !== null,
  });
  if (!computer.data || !fleet) return false;
  const kind = thisComputerView(computer.data, fleet.machines, false)?.kind;
  return kind !== undefined && kind !== "here";
}

/**
 * Use this computer, on a Cortex's Cortex page in the desktop app: makes a join code here and hands it to the app, which
 * asks in a dialog of its own before this computer's runner joins (docs/features/desktop.md#use-this-computer). Null in a
 * browser, and once this computer is one of the machines.
 */
export function useThisComputerLine(data: FleetResponse | undefined): ReactNode {
  const bridge = thisComputerBridgeOf(desktopBridge());
  const queryClient = useQueryClient();
  const readOnly = useReadOnly();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [justJoined, setJustJoined] = useState(false);
  const computer = useQuery({
    queryKey: THIS_COMPUTER_KEY,
    queryFn: () => bridge!.read(),
    enabled: bridge !== null,
  });
  const view = computer.data && data ? thisComputerView(computer.data, data.machines, justJoined) : null;
  const joining = view?.kind === "joining";

  // The Fleet lists the machine once it has connected: look again until it does.
  useEffect(() => {
    if (!joining) return;
    const timer = setInterval(() => {
      if (pageHidden()) return;
      void queryClient.invalidateQueries({ queryKey: queryKeys.fleet });
      void queryClient.invalidateQueries({ queryKey: THIS_COMPUTER_KEY });
    }, FOLLOW_MS);
    return () => clearInterval(timer);
  }, [joining, queryClient]);

  if (!bridge || !view || view.kind === "here") return null;

  async function use() {
    if (!bridge) return;
    setBusy(true);
    setError(null);
    let made: NewJoinCode | null = null;
    try {
      made = await api<NewJoinCode>(JOIN_CODES_PATH, { method: "POST" });
      const result = await bridge.join(made.code);
      if (result.outcome === "joined") {
        setJustJoined(true);
        queryClient.setQueryData(THIS_COMPUTER_KEY, result.computer);
        made = null;
      } else if (result.outcome === "failed") {
        setError(result.error);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      // A code nobody used would otherwise stay good for its ten minutes.
      if (made)
        void api<void>(`${JOIN_CODES_PATH}/${encodeURIComponent(made.id)}`, { method: "DELETE" }).catch(() => {});
      setBusy(false);
    }
  }

  switch (view.kind) {
    case "joining":
      return (
        <PageLine
          id="server.fleet.this-computer"
          role="status"
          icon={<LaptopIcon />}
          title="This computer has joined"
          line="Waiting for it to connect…"
          action={<Spinner size="xs" />}
        />
      );
    case "elsewhere":
      return (
        <PageLine
          id="server.fleet.this-computer"
          icon={<LaptopIcon />}
          title={`This computer runs agents for ${view.board}`}
          line="It can only work for one Cortex. To use it here, end that first by running this on it:"
        >
          <div className="max-w-sm">
            <CommandSnippet command={`${SERVER_LAUNCHER_NAME} connect stop`} />
          </div>
        </PageLine>
      );
    case "stopped":
      return (
        <PageLine
          id="server.fleet.this-computer"
          icon={<LaptopIcon />}
          title="This computer can't run agents now"
          // The app says it in a sentence of its own: not running, of another version, or not answering.
          line={view.error}
          action={
            <Button size="sm" variant="outline" disabled={computer.isFetching} onClick={() => void computer.refetch()}>
              Look again
            </Button>
          }
        />
      );
    case "offer":
      return (
        <PageLine
          id="server.fleet.this-computer"
          icon={<LaptopIcon />}
          title="Run agents on this computer too?"
          line="It isn't connected to Cortex yet. The app asks you before it joins."
          action={
            <Button size="sm" variant="outline" disabled={busy || readOnly} onClick={() => void use()}>
              {busy ? <Spinner size="xs" /> : null}
              {busy ? "Waiting for you…" : "Use this computer"}
            </Button>
          }
        >
          {error ? (
            <p role="alert" className="text-xs break-words text-destructive-foreground">
              {error}
            </p>
          ) : null}
        </PageLine>
      );
  }
}

import { JOIN_CODES_PATH, SERVER_LAUNCHER_NAME, type FleetResponse, type NewJoinCode } from "@repo/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { LaptopIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "~/components/ui/button";
import { api } from "~/lib/api";
import { desktopBridge } from "~/lib/desktopBridge";
import { queryKeys } from "~/state/queries";
import { SettingsGroup, SettingsRow, StatusDot } from "../shell/settingsLayout";
import { Callout } from "./parts";
import { thisComputerBridgeOf, thisComputerView, type ThisComputerView } from "./thisComputer.logic";

/** How often the row looks again while this computer is joining. */
const FOLLOW_MS = 2_000;
const THIS_COMPUTER_KEY = ["desktop", "this-computer"] as const;

function rowStatus(view: ThisComputerView): { status: string; tone: "success" | "warning" | "danger" | "muted" } {
  switch (view.kind) {
    case "here":
      return {
        status:
          view.machine.connection === "connected"
            ? `This computer runs tasks for this board, as ${view.machine.name}.`
            : `This computer is ${view.machine.name} here, and isn't connected now.`,
        tone: view.machine.connection === "connected" ? "success" : "warning",
      };
    case "joining":
      return { status: "Joined. Waiting for it to connect…", tone: "warning" };
    case "elsewhere":
      return {
        status: `This computer runs tasks for ${view.board}, and a machine serves one board. End that first: run ${SERVER_LAUNCHER_NAME} connect stop.`,
        tone: "muted",
      };
    case "stopped":
      // The app says it in a sentence of its own: not running, of another version, or not answering.
      return { status: view.error, tone: "danger" };
    case "offer":
      return { status: "Not one of this board's machines.", tone: "muted" };
  }
}

/**
 * This computer's runner's install id, in the desktop app (`Machine.instanceId` of the machine that is this computer);
 * null in a browser, or while the app hasn't said.
 */
export function useThisComputerInstanceId(): string | null {
  const bridge = thisComputerBridgeOf(desktopBridge());
  const computer = useQuery({ queryKey: THIS_COMPUTER_KEY, queryFn: () => bridge!.read(), enabled: bridge !== null });
  return computer.data?.instanceId ?? null;
}

/**
 * Use this computer, on a Cortex's Cortex page in the desktop app: makes a join code here and hands it to the app, which
 * asks in a dialog of its own before this computer's runner joins (docs/features/desktop.md#use-this-computer).
 */
export function ThisComputerRow({ data }: { data: FleetResponse }) {
  const bridge = thisComputerBridgeOf(desktopBridge());
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [justJoined, setJustJoined] = useState(false);
  const computer = useQuery({
    queryKey: THIS_COMPUTER_KEY,
    queryFn: () => bridge!.read(),
    enabled: bridge !== null,
  });
  const view = computer.data ? thisComputerView(computer.data, data.machines, justJoined) : null;
  const joining = view?.kind === "joining";

  // The Fleet lists the machine once it has connected: look again until it does.
  useEffect(() => {
    if (!joining) return;
    const timer = setInterval(() => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.fleet });
      void queryClient.invalidateQueries({ queryKey: THIS_COMPUTER_KEY });
    }, FOLLOW_MS);
    return () => clearInterval(timer);
  }, [joining, queryClient]);

  if (!bridge || !view) return null;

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

  const { status, tone } = rowStatus(view);
  return (
    <SettingsGroup>
      <SettingsRow
        id="server.fleet.this-computer"
        title={
          <span className="inline-flex items-center gap-1.5">
            <LaptopIcon className="size-3.5 text-muted-foreground" aria-hidden />
            Use this computer
          </span>
        }
        description="Let this board run tasks on the computer this app runs on, with its runner. The app asks you first."
        status={
          <span className="inline-flex items-start gap-1.5">
            <StatusDot tone={tone} label={view.kind} className="mt-1" />
            <span>{status}</span>
          </span>
        }
        control={
          view.kind === "offer" ? (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void use()}>
              {busy ? "Waiting for the app…" : "Use this computer"}
            </Button>
          ) : view.kind === "stopped" ? (
            <Button size="sm" variant="outline" onClick={() => void computer.refetch()}>
              Look again
            </Button>
          ) : null
        }
      >
        {error ? (
          <div className="mt-3">
            <Callout tone="error">
              <p>{error}</p>
            </Callout>
          </div>
        ) : null}
      </SettingsRow>
    </SettingsGroup>
  );
}

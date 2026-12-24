import {
  CLOUD_MCP_NAME,
  mcpCommand,
  PARTS_ON_CONNECT,
  PROVIDERS,
  type AppSettings,
  type MachineProviders,
  type ProviderStatus,
} from "@repo/contracts";
import { RefreshCwIcon } from "lucide-react";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import {
  useMachineProviders,
  useRequestMachineUpdate,
  useRescanMachineProviders,
  useSetMachineCliPath,
} from "~/state/fleet";
import { useCantManage } from "~/state/queries";
import { BlurInput } from "../shell/BlurInput";
import { useThisComputerInstanceId } from "../fleet/thisComputer";
import { cliPathRowId, versionOf } from "../providers.logic";
import {
  CommandSnippet,
  SettingsGroup,
  SettingsNote,
  SettingsRow,
  SettingsSectionHeader,
  SETTINGS_TEXT_WIDTH,
  StatusDot,
  StatusLine,
} from "../shell/settingsLayout";
import {
  machineCardState,
  machineProviderRows,
  orderMachines,
  providersError,
  type MachineProviderRow,
} from "./machineProviders.logic";
import { ProviderIcon } from "./ProviderIcon";

/**
 * Settings › Providers, on each machine: what each connected machine found of the providers switched on, as it
 * last said (docs/features/plan-limits.md). Cortex keeps each machine's last report, so an offline machine still shows
 * what it had. The CLI path is the machine's own; everything else about a provider is the board's, above.
 */
export function MachineProvidersSection({ providers }: { providers: AppSettings["providers"] }) {
  const read = useMachineProviders(PARTS_ON_CONNECT);
  const thisComputer = useThisComputerInstanceId();
  const rescanAll = useRescanMachineProviders();
  if (!providers.some((p) => p.enabled)) return null;
  const machines = orderMachines(read.data?.machines ?? [], thisComputer);
  const anyConnected = machines.some((m) => m.state !== "offline");
  return (
    <section id="agents.providers.machines" className="scroll-mt-4 space-y-2.5">
      <SettingsSectionHeader
        title="On each machine"
        headerAction={
          machines.length > 0 ? (
            <Button
              size="xs"
              variant="ghost-muted"
              className="-me-2"
              disabled={rescanAll.isPending || !anyConnected}
              aria-busy={rescanAll.isPending}
              title={anyConnected ? "Ask every connected machine again" : "No machine is connected"}
              onClick={() => rescanAll.mutate({})}
            >
              <RefreshCwIcon className={cn(rescanAll.isPending && "motion-safe:visible-animate-spin")} />
              <span className="hidden sm:inline">{rescanAll.isPending ? "Rescanning…" : "Rescan all"}</span>
            </Button>
          ) : null
        }
      />
      {read.isPending ? (
        <SettingsGroup>
          <SettingsNote>Asking the machines…</SettingsNote>
        </SettingsGroup>
      ) : read.isError ? (
        <SettingsGroup>
          <SettingsNote>Couldn't read the machines: {read.error.message}</SettingsNote>
        </SettingsGroup>
      ) : machines.length === 0 ? (
        <SettingsGroup>
          <SettingsNote>No machine yet: add one under Cortex.</SettingsNote>
        </SettingsGroup>
      ) : (
        machines.map((entry, index) => (
          <MachineCard
            key={entry.machine.id}
            entry={entry}
            providers={providers}
            thisComputer={thisComputer !== null && entry.machine.instanceId === thisComputer}
            // Links to a provider's row (`agents.providers.codex.cli-path`) open the first card's (cliPathRowId).
            primary={index === 0}
            rescanningAll={rescanAll.isPending}
          />
        ))
      )}
    </section>
  );
}

function MachineCard({
  entry,
  providers,
  thisComputer,
  primary,
  rescanningAll,
}: {
  entry: MachineProviders;
  providers: AppSettings["providers"];
  thisComputer: boolean;
  primary: boolean;
  rescanningAll: boolean;
}) {
  const rescan = useRescanMachineProviders();
  const update = useRequestMachineUpdate();
  const cantManage = useCantManage();
  const state = machineCardState(entry);
  const rows = machineProviderRows(entry, providers);
  const error = providersError(entry);
  const busy = rescan.isPending || (rescanningAll && state.rescanBlocked === null);
  const mcpUrl = entry.report.providers?.ok ? entry.report.providers.value.mcpUrl : null;
  const { name } = entry.machine;
  return (
    <SettingsGroup
      id={`agents.providers.machine-${entry.machine.id}`}
      className={cn(entry.state === "offline" && "opacity-75")}
    >
      <SettingsRow
        title={
          <span className="flex flex-wrap items-center gap-2">
            {name}
            {thisComputer ? (
              <Badge variant="info" size="sm">
                This computer
              </Badge>
            ) : null}
          </span>
        }
        status={
          <span className="flex items-start gap-1.5">
            <StatusDot tone={state.tone} label={state.label} className="mt-1" />
            <span>
              <span className="text-foreground/80">{state.label}.</span> {state.line}
            </span>
          </span>
        }
        control={
          <>
            {entry.state === "needsUpdate" && !cantManage ? (
              <Button
                size="sm"
                variant="outline"
                disabled={update.isPending}
                onClick={() => update.mutate({ id: entry.machine.id, now: false })}
              >
                Update {name}
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="outline"
              disabled={busy || state.rescanBlocked !== null}
              aria-busy={busy}
              title={state.rescanBlocked ?? `Ask ${name} again`}
              onClick={() => rescan.mutate({ machineId: entry.machine.id })}
            >
              <RefreshCwIcon className={cn(busy && "motion-safe:visible-animate-spin")} />
              {busy ? "Rescanning…" : "Rescan"}
            </Button>
          </>
        }
      />
      {error ? <SettingsNote>Couldn't read its agents: {error}</SettingsNote> : null}
      {state.empty ? (
        <SettingsNote>
          {entry.state === "live" ? `Asking ${name}…` : `No report yet: ${name} hasn't said what it has.`}
        </SettingsNote>
      ) : (
        rows.map((row) => (
          <ProviderOnMachine
            key={row.id}
            row={row}
            machineId={entry.machine.id}
            machineName={name}
            primary={primary}
            mcpUrl={mcpUrl}
            editBlocked={state.rescanBlocked}
          />
        ))
      )}
    </SettingsGroup>
  );
}

/** One provider on one machine: what it found, and the CLI path it runs there. */
function ProviderOnMachine({
  row,
  machineId,
  machineName,
  primary,
  mcpUrl,
  editBlocked,
}: {
  row: MachineProviderRow;
  machineId: string;
  machineName: string;
  primary: boolean;
  mcpUrl: string | null;
  /** Why its path can't be set now (the machine isn't connected, or needs an update); null when it can. */
  editBlocked: string | null;
}) {
  const setPath = useSetMachineCliPath();
  const info = PROVIDERS[row.id];
  const title = (
    <span className="flex items-center gap-2">
      <ProviderIcon id={row.id} />
      {row.label}
    </span>
  );
  // One verdict; what the machine found (path, version, MCP, models) is behind Details.
  const status = (
    <span className="flex items-start gap-1.5">
      <StatusDot tone={row.dot.tone} label={row.dot.label} className="mt-1" />
      <span>{row.dot.label}</span>
    </span>
  );
  const found = row.status ? (
    <details className="mt-1 text-xs text-muted-foreground">
      <summary className="cursor-pointer select-none">Details</summary>
      <span className="mt-1 flex flex-col gap-1">
        <Found id={row.id} status={row.status} ownMcp={row.ownMcp} />
      </span>
    </details>
  ) : null;
  if (!info.cli)
    return (
      <SettingsRow title={title} status={status}>
        {found}
      </SettingsRow>
    );
  // The command shows only while the MCP server isn't registered there: once it is, it is noise.
  const command =
    row.status?.cli?.found && row.status.mcp && !row.status.mcp.registered && mcpUrl
      ? mcpCommand(row.id, CLOUD_MCP_NAME, mcpUrl)
      : undefined;
  const label = `${info.label} CLI path on ${machineName}`;
  const control = (
    <BlurInput
      aria-label={label}
      size="sm"
      className={SETTINGS_TEXT_WIDTH}
      placeholder={info.cli}
      disabled={editBlocked !== null}
      title={editBlocked ?? undefined}
      value={row.cliPath}
      onSave={(next) => setPath.mutate({ machineId, provider: row.id, path: next.trim() || null })}
    />
  );
  const children = (
    <>
      {found}
      {command ? (
        <div className="mt-2 space-y-1">
          <p className="text-xs text-muted-foreground">Register the board's MCP server there:</p>
          <CommandSnippet command={command} />
        </div>
      ) : null}
    </>
  );
  return (
    <SettingsRow id={cliPathRowId(row.id, machineId, primary)} title={title} status={status} control={control}>
      {children}
    </SettingsRow>
  );
}

/** What the machine found of a provider: its CLI, the board's MCP server in it, its models and the user's servers. */
function Found({
  id,
  status,
  ownMcp,
}: {
  id: MachineProviderRow["id"];
  status: ProviderStatus;
  ownMcp: string[] | null | undefined;
}) {
  if (id === "t3-code") {
    return status.t3?.detected ? (
      <StatusLine badge={<Badge variant="success">Running</Badge>}>
        {status.t3.label ?? status.t3.origin ?? "T3 Code"}
      </StatusLine>
    ) : (
      <StatusLine badge={<Badge variant="outline">Not running</Badge>} />
    );
  }
  const { cli, mcp, models } = status;
  return (
    <>
      {cli ? (
        cli.found ? (
          <StatusLine badge={<Badge variant="success">{cli.version ? versionOf(cli.version) : "Found"}</Badge>}>
            <span className="font-mono">{cli.path}</span>
          </StatusLine>
        ) : (
          <StatusLine badge={<Badge variant="warning">Not working</Badge>}>{cli.error}</StatusLine>
        )
      ) : null}
      {cli?.found && mcp ? <McpLine mcp={mcp} /> : null}
      {/* A CLI that doesn't run can't list models either: its Not working line already says why. */}
      {models && !(cli?.found === false && models.error) ? (
        models.error ? (
          <StatusLine badge={<Badge variant="warning">Models not listed</Badge>}>{models.error}</StatusLine>
        ) : (
          <StatusLine badge={<Badge variant="outline">{models.count} models</Badge>} />
        )
      ) : null}
      {ownMcp !== undefined ? (
        // Not a StatusLine: that breaks anywhere, for paths, and this list should wrap between names.
        <span className="min-w-0 break-words">
          Your MCP servers there: {ownMcp === null ? "it can't say" : ownMcp.length > 0 ? ownMcp.join(", ") : "none"}
        </span>
      ) : null}
    </>
  );
}

function McpLine({ mcp }: { mcp: NonNullable<ProviderStatus["mcp"]> }) {
  // The provider's dot already says it isn't registered, and the command to register it follows: only why is left.
  if (!mcp.registered) return mcp.detail ? <StatusLine>{mcp.detail}</StatusLine> : null;
  const where = [mcp.name, mcp.scope && `${mcp.scope} scope`].filter(Boolean).join(", ");
  return (
    <StatusLine
      badge={
        <Badge variant={mcp.connected === false ? "warning" : "success"}>
          {mcp.connected === false ? "MCP not connected" : "MCP registered"}
        </Badge>
      }
    >
      {where}
      {mcp.connected === false && mcp.detail ? ` · ${mcp.detail}` : null}
    </StatusLine>
  );
}

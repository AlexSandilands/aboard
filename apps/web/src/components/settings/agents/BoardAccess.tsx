// A provider's way to the board on each machine: the board's MCP server and its skills (docs/features/mcp.md#board-access).
// Switching the provider on sets both up; Connect is for where that hasn't happened.
import { CLOUD_MCP_NAME, type ProviderAttention, type ProviderId, PROVIDERS } from "@repo/contracts";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { machineAnchor, useConnectBoard, useQuietProvider } from "~/state/fleet";
import { useCanManage } from "~/state/queries";
import { boardAccessRowId } from "../providers.logic";
import { CommandSnippet, SettingsLink, SettingsNote, SettingsRow, StatusDot } from "../shell/settingsLayout";
import { useOpenSettings } from "../shell/settingsNavigation";
import { troubleText } from "../shell/waiting.logic";
import { MachineRows } from "./MachineRows";
import type { RowSearch } from "./machineRows.logic";
import { cantAsk } from "./connectAgents.logic";
import { accessLine, type Line, type Standing, type StandingRow } from "./providersPage.logic";
import { DetailSection } from "./SplitCard";

export const StatusText = ({ line }: { line: Line }) => (
  <span className="flex items-center gap-1.5">
    <StatusDot tone={line.tone} label={line.text} />
    {line.text}
  </span>
);

export function BoardAccess({
  id,
  rows,
  needsUpdate,
  search,
}: {
  id: ProviderId;
  rows: readonly StandingRow[];
  /** The one over the machines above. */
  search: RowSearch;
  /** Whether a machine runs a version that can't be asked to connect a provider. */
  needsUpdate: (machineId: string) => boolean;
}) {
  const openSettings = useOpenSettings();
  const { label } = PROVIDERS[id];
  if (id === "t3-code") {
    return (
      <DetailSection title="Board access">
        <SettingsNote>
          A thread uses the board access of the agent it runs, so it's set up on Claude Code, Codex or Antigravity.
        </SettingsNote>
      </DetailSection>
    );
  }
  // Those that have the CLI.
  const there = rows.filter((row) => row.skills !== null);
  if (there.length === 0) return null;
  const only = rows.length === 1 ? there[0]!.standing : null;
  return (
    <DetailSection
      id={`agents.providers.${id}.mcp`}
      title="Board access"
      info={`For ${label} sessions you start yourself, and T3 Code threads that run ${label}. Work started from the board or by Sail always has it.`}
    >
      {only ? (
        <>
          <SettingsRow
            id={boardAccessRowId(id, only.machine.id)}
            title="MCP server"
            description={`Lets ${label} read and update your tasks.`}
            status={<StatusText line={accessLine(only.access!)} />}
            control={<Connect id={id} standing={only} needsUpdate={needsUpdate(only.machine.id)} />}
          >
            <NotConnected standing={only} needsUpdate={needsUpdate(only.machine.id)} />
          </SettingsRow>
          <SettingsRow
            title="Skills"
            description="How to plan, track and review work on the board. Kept up to date for you."
            status={<StatusText line={there[0]!.skills!} />}
            control={
              <Button size="sm" variant="ghost-muted" onClick={() => openSettings("skills")}>
                See skills
              </Button>
            }
          />
        </>
      ) : (
        <MachineRows all={rows} rows={there} search={search}>
          {({ standing: s, skills }) => {
            const access = accessLine(s.access!);
            return (
              <SettingsRow
                key={s.machine.id}
                id={boardAccessRowId(id, s.machine.id)}
                title={s.machine.name}
                status={
                  <span className="flex flex-wrap items-center gap-x-4 gap-y-0.5">
                    <StatusText line={{ ...access, text: `MCP server: ${access.text.toLowerCase()}` }} />
                    <StatusText line={skills!} />
                  </span>
                }
                control={<Connect id={id} standing={s} needsUpdate={needsUpdate(s.machine.id)} />}
              >
                <NotConnected standing={s} needsUpdate={needsUpdate(s.machine.id)} />
              </SettingsRow>
            );
          }}
        </MachineRows>
      )}
    </DetailSection>
  );
}

function Connect({ id, standing, needsUpdate }: { id: ProviderId; standing: Standing; needsUpdate: boolean }) {
  const connect = useConnectBoard();
  const { machine, access } = standing;
  if (access?.state === "connected") return null;
  const busy = connect.isPending || access?.state === "connecting";
  const blocked = cantAsk(standing, () => needsUpdate);
  return (
    <>
      <Remind standing={standing} of="board" />
      <Button
        size="sm"
        variant="outline"
        aria-label={`Connect ${PROVIDERS[id].label} on ${machine.name} to the board`}
        disabled={busy || blocked !== null}
        title={blocked ?? undefined}
        onClick={() => connect.mutate({ machineId: machine.id, provider: id })}
      >
        {busy ? "Connecting…" : "Connect"}
      </Button>
    </>
  );
}

/** Stops the dots for one trouble with a provider on a machine, or brings them back. Only where the dots show. */
export function Remind({ standing: { machine, access }, of }: { standing: Standing; of: ProviderAttention }) {
  const quiet = useQuietProvider();
  if (useCanManage() !== true || !access?.attention.includes(of)) return null;
  const silenced = access.quiet.includes(of);
  const words = silenced ? "Remind me again" : "Don't remind me";
  return (
    <Button
      size="sm"
      variant="ghost-muted"
      aria-label={`${words} that ${troubleText(access.provider, machine.name, of)}`}
      busy={quiet.isPending}
      onClick={() => quiet.mutate({ machineId: machine.id, provider: access.provider, trouble: of, quiet: !silenced })}
    >
      {words}
    </Button>
  );
}

/** Why it isn't connected, and the same thing by hand, for whoever wants to see what Connect runs. */
export function NotConnected({ standing, needsUpdate }: { standing: Standing; needsUpdate: boolean }) {
  const [open, setOpen] = useState(false);
  const { access, machine } = standing;
  if (!access || access.state === "connected" || access.state === "connecting") return null;
  return (
    <div className="mt-1.5 space-y-1.5 text-xs text-muted-foreground">
      {access.error ? <p className="max-w-xl break-words">{access.error}</p> : null}
      {needsUpdate ? (
        <p>
          {machine.name} runs a version that can't do this from here:{" "}
          <SettingsLink to={machineAnchor(machine.id)}>update it</SettingsLink> first.
        </p>
      ) : null}
      {access.command === null ? null : open ? (
        <>
          {access.nameUnchecked ? (
            <p>
              If {PROVIDERS[access.provider].label} already has a server called {CLOUD_MCP_NAME}, use another name, such
              as {CLOUD_MCP_NAME}-2, or that one may be replaced.
            </p>
          ) : null}
          <CommandSnippet command={access.command} />
        </>
      ) : (
        <button
          type="button"
          className="cursor-pointer rounded-sm underline underline-offset-2 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => setOpen(true)}
        >
          Or run the command yourself
        </button>
      )}
    </div>
  );
}

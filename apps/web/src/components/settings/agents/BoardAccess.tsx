// A provider's way to the board on each machine: the board's MCP server and its skills (docs/features/mcp.md#board-access).
// Switching the provider on sets both up; Connect is for where that hasn't happened.
import { CLOUD_MCP_NAME, type MachineSkillSync, type ProviderId, PROVIDERS } from "@repo/contracts";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { machineAnchor, useConnectBoard } from "~/state/fleet";
import { useSkillSync } from "~/state/skills";
import { CommandSnippet, SettingsLink, SettingsNote, SettingsRow, StatusDot } from "../shell/settingsLayout";
import { useOpenSettings } from "../shell/settingsNavigation";
import { MachineRows } from "./MachineRows";
import type { RowSearch } from "./machineRows.logic";
import { accessLine, type Line, skillsLine, type Standing, standingRow } from "./providersPage.logic";
import { DetailSection } from "./SplitCard";

export const StatusText = ({ line }: { line: Line }) => (
  <span className="flex items-center gap-1.5">
    <StatusDot tone={line.tone} label={line.text} />
    {line.text}
  </span>
);

export function BoardAccess({
  id,
  list,
  needsUpdate,
  search,
}: {
  id: ProviderId;
  list: readonly Standing[];
  /** The one over the machines above. */
  search: RowSearch;
  /** Whether a machine runs a version that can't be asked to connect a provider. */
  needsUpdate: (machineId: string) => boolean;
}) {
  const syncs = useSkillSync().data;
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
  const there = list.filter((s) => s.access !== null && s.access.state !== "absent");
  if (there.length === 0) return null;
  const rowId = `agents.providers.${id}.mcp`;
  const syncOn = (s: Standing): MachineSkillSync | undefined => syncs?.find((sync) => sync.machineId === s.machine.id);
  const only = list.length === 1 ? there[0]! : null;
  return (
    <DetailSection
      title="Board access"
      info={`For ${label} sessions you start yourself, and T3 Code threads that run ${label}. Work started from the board or by Sail always has it.`}
    >
      {only ? (
        <>
          <SettingsRow
            id={rowId}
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
            status={<StatusText line={skillsLine(id, syncOn(only))} />}
            control={
              <Button size="sm" variant="ghost-muted" onClick={() => openSettings("skills")}>
                See skills
              </Button>
            }
          />
        </>
      ) : (
        <MachineRows all={list.map(standingRow)} rows={there.map(standingRow)} search={search}>
          {({ standing: s }) => {
            const access = accessLine(s.access!);
            return (
              <SettingsRow
                key={s.machine.id}
                {...(s === there[0] ? { id: rowId } : {})}
                title={s.machine.name}
                status={
                  <span className="flex flex-wrap items-center gap-x-4 gap-y-0.5">
                    <StatusText line={{ ...access, text: `MCP server: ${access.text.toLowerCase()}` }} />
                    <StatusText line={skillsLine(id, syncOn(s))} />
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
  const blocked = standing.blocked ?? (needsUpdate ? `${machine.name} needs an update first` : null);
  return (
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
  );
}

/** Why it isn't connected, and the same thing by hand, for whoever wants to see what Connect runs. */
function NotConnected({ standing, needsUpdate }: { standing: Standing; needsUpdate: boolean }) {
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

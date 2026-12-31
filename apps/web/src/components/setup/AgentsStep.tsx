// The setup guide's Agents step, with the parts of Settings › Providers: every agent app the board works with, found on a
// machine or not, and what connecting the ticked ones writes. T3 Code, which runs agents, is optional.
import { type AppSettings, type ProviderId, type ProviderSetting, PROVIDERS, t3NotAnswering } from "@repo/contracts";
import { CheckIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { NotConnected, StatusText } from "~/components/settings/agents/BoardAccess";
import { GetIt, WhatConnectingAdds } from "~/components/settings/agents/ConnectAgents";
import { asSentence } from "~/components/settings/fleet/fleet.logic";
import {
  type Agent,
  AGENT_APPS,
  added,
  agentOf,
  outOfReach,
  switchedOn,
  toConnect,
} from "~/components/settings/agents/connectAgents.logic";
import { ProviderIcon } from "~/components/settings/agents/ProviderIcon";
import { T3Row } from "~/components/settings/agents/T3Row";
import { type Standings, useLookAgain, useStandings } from "~/components/settings/agents/useStandings";
import { useAddMachine } from "~/components/settings/cortex/useAddMachine";
import { CommandSnippet, SettingsNote, SettingsRow } from "~/components/settings/shell/settingsLayout";
import { CardGroup } from "~/components/shared/CardGroup";
import { Spinner } from "~/components/ui/spinner";
import { Switch } from "~/components/ui/switch";
import { useConnectBoard } from "~/state/fleet";
import { useUpdateProviders } from "~/state/mutations";
import { useLetInLocally, useSettingsSelect } from "~/state/queries";
import { type Action, Frame } from "./Frame";
import { useGuide } from "./guide";

const selectProviders = (settings: AppSettings) => settings.providers;
const NO_PROVIDERS: ProviderSetting[] = [];

/** How long a machine has to say that it is connecting, before its agent can be connected again. */
const ASKED_MS = 15_000;

export function AgentsStep() {
  const standings = useStandings();
  const providers = useSettingsSelect(selectProviders) ?? NO_PROVIDERS;
  const local = useLetInLocally();
  const look = useLookAgain(standings.machines);
  const addMachine = useAddMachine();
  const update = useUpdateProviders();
  const connect = useConnectBoard();
  const [unticked, setUnticked] = useState<ReadonlySet<ProviderId>>(new Set());
  const { asked, ask } = useAsked();

  const on = (id: ProviderId) => providers.some((p) => p.id === id && p.enabled);
  const agents = AGENT_APPS.map((id) => {
    const agent = agentOf(id, standings.of(id), on(id));
    const waits = agent.state === "found" && !agent.error && asked.has(id);
    return waits
      ? { ...agent, state: "connecting" as const, line: { tone: "muted" as const, text: "Connecting…" } }
      : agent;
  });
  const found = agents.filter((a) => a.state === "found");
  /** Why Connect can do nothing for an agent now: its row says so instead of having a switch. */
  const blocked = new Map(found.map((a) => [a.id, outOfReach(standings.of(a.id), standings.needsUpdate)]));
  const chosen = found.filter((a) => !unticked.has(a.id) && !blocked.get(a.id));
  const connected = agents.some((a) => a.state === "connected");
  const connecting = agents.some((a) => a.state === "connecting");
  const none = !connected && !connecting && found.length === 0;
  const adds = chosen.flatMap(({ id }) => added(id, standings.of(id), on(id), standings));

  const connectChosen = () => {
    const ids = chosen.map((a) => a.id);
    ask(ids);
    const off = ids.filter((id) => !on(id));
    // Cortex connects one that is switched on wherever it is; one that is on already failed there, or was taken out.
    if (off.length > 0) update.mutate((current) => switchedOn(current, off));
    for (const id of ids.filter(on)) {
      for (const machineId of toConnect(standings.of(id), standings.needsUpdate))
        connect.mutate({ machineId, provider: id });
    }
  };

  // This computer's own runner is a moment behind Cortex at a first start; a Cortex elsewhere has no computer at first.
  const { unsaid } = standings;
  const noMachine = !unsaid && standings.machines.length === 0;
  // Nothing is connected while what it writes can't be said.
  const primary: Action = unsaid
    ? unsaid.failed
      ? { label: "Try again", onClick: standings.retry }
      : { label: "Connect agents", disabled: true, onClick: () => {} }
    : noMachine
      ? { label: "Add a computer", disabled: local !== false, onClick: addMachine.add }
      : connecting
        ? { label: "Connecting…", busy: true, onClick: () => {} }
        : none
          ? { label: "Look again", busy: look.busy, disabled: !look.possible, onClick: look.look }
          : {
              label:
                chosen.length === 0
                  ? "Connect agents"
                  : `Connect ${chosen.length === 1 ? PROVIDERS[chosen[0]!.id].label : `${chosen.length} agents`}`,
              // Trying one again that failed: its row keeps saying so until its machine answers.
              busy: connect.isPending,
              disabled: chosen.length === 0,
              onClick: connectChosen,
            };
  return (
    <Frame
      id="agents"
      title="Connect your agents"
      line={
        noMachine && local === false
          ? "Your agents run on your own computers, so add one first. The board then finds the agents on it."
          : !unsaid && none && agents.every((a) => a.state === "absent")
            ? `None of these is on ${standings.machines.length > 1 ? "your computers" : "this computer"} yet. Install one and sign in to it, then look again.`
            : "Once connected, they can read and update your tasks. One is enough to start."
      }
      done={connected && !connecting && chosen.length === 0}
      primary={primary}
    >
      {noMachine || unsaid ? (
        <CardGroup>
          <SettingsNote>
            {(unsaid?.failed ? `Couldn't read what your machines have. ${asSentence(unsaid.text)}` : unsaid?.text) ??
              (local === false ? (
                "No computer is connected yet."
              ) : (
                <span role="status" className="flex items-center gap-2">
                  <Spinner className="size-3" /> Looking for the agents on this computer…
                </span>
              ))}
          </SettingsNote>
        </CardGroup>
      ) : (
        <>
          <CardGroup>
            {agents.map((agent) => (
              <AgentRow
                // A new row for each state: Chromium stops laying out one that gains lines under it, as with an error.
                key={`${agent.id} ${agent.state}`}
                agent={agent}
                standings={standings}
                blocked={blocked.get(agent.id) ?? null}
                ticked={!unticked.has(agent.id)}
                onTick={(ticked) =>
                  setUnticked((now) => {
                    const next = new Set(now);
                    if (ticked) next.delete(agent.id);
                    else next.add(agent.id);
                    return next;
                  })
                }
              />
            ))}
          </CardGroup>
          {adds.length > 0 ? (
            <section>
              <h3 className="mb-2 text-xs font-medium text-foreground/80">What connecting adds</h3>
              <WhatConnectingAdds adds={adds} standings={standings} />
            </section>
          ) : null}
          <T3Part
            standings={standings}
            on={on("t3-code")}
            onUse={() => update.mutate((c) => switchedOn(c, ["t3-code"]))}
          />
        </>
      )}
      {addMachine.dialog}
    </Frame>
  );
}

/** The agents just asked to connect, until their machine has said so: between the two they would look unconnected. */
function useAsked() {
  const [asked, setAsked] = useState<ReadonlySet<ProviderId>>(new Set());
  useEffect(() => {
    if (asked.size === 0) return;
    const timer = setTimeout(() => setAsked(new Set()), ASKED_MS);
    return () => clearTimeout(timer);
  }, [asked]);
  return { asked, ask: (ids: readonly ProviderId[]) => setAsked(new Set(ids)) };
}

const Name = ({ id, optional = false }: { id: ProviderId; optional?: boolean }) => (
  <span className="flex items-center gap-2.5">
    <ProviderIcon id={id} className="size-4.5" />
    {PROVIDERS[id].label}
    {optional ? <span className="text-xs font-normal text-muted-foreground">Optional</span> : null}
  </span>
);

function AgentRow({
  agent,
  standings,
  blocked,
  ticked,
  onTick,
}: {
  agent: Agent;
  standings: Standings;
  blocked: string | null;
  ticked: boolean;
  onTick: (ticked: boolean) => void;
}) {
  const { id, state, line, signIn } = agent;
  const { label } = PROVIDERS[id];
  const failed = standings.of(id).filter((s) => s.access?.state === "failed");
  return (
    <SettingsRow
      title={<Name id={id} />}
      status={<StatusText line={line} />}
      beside
      control={
        state === "absent" ? (
          <GetIt id={id} machines={standings.machines} />
        ) : state === "connected" ? (
          <CheckIcon aria-hidden className="size-4 text-success" />
        ) : state === "connecting" ? (
          <Spinner className="size-4" />
        ) : state === "found" && blocked === null ? (
          <Switch aria-label={`Connect ${label}`} checked={ticked} onCheckedChange={onTick} />
        ) : undefined
      }
    >
      {blocked !== null && !failed.some((s) => standings.needsUpdate(s.machine.id)) ? (
        <p className="mt-1 text-xs text-muted-foreground">{asSentence(blocked)}</p>
      ) : null}
      {agent.error && state !== "connecting"
        ? failed.map((s) => (
            <div key={s.machine.id} className="mt-2">
              <NotConnected standing={s} needsUpdate={standings.needsUpdate(s.machine.id)} />
            </div>
          ))
        : null}
      {signIn ? (
        <div className="mt-2 max-w-xl space-y-1">
          <p className="text-xs text-muted-foreground">
            Sign in on {standings.machines.length > 1 ? signIn.machine.name : "this computer"}, in a terminal:
          </p>
          <CommandSnippet command={signIn.command} />
        </div>
      ) : null}
    </SettingsRow>
  );
}

/** The one provider that isn't an agent itself: it runs them. Nothing waits for it. */
function T3Part({ standings, on, onUse }: { standings: Standings; on: boolean; onUse: () => void }) {
  const { path } = useGuide();
  // On this computer, or on the first there is: Settings has the rest.
  const [standing] = standings.of("t3-code");
  if (!standing) return null;
  const { machine, ready } = standing;
  return (
    <CardGroup>
      <T3Row
        standing={standing}
        title={<Name id="t3-code" optional />}
        description={
          path === "sail"
            ? "Runs your agents in threads. Sail's agents then work there, where you can watch them."
            : "Runs your agents in threads, which you can then start from a task."
        }
        primary={false}
        other={
          machine.t3?.state === "not-running" && !t3NotAnswering(machine.t3) ? (
            <GetIt id="t3-code" machines={standings.machines} />
          ) : ready && on ? (
            <CheckIcon aria-hidden className="size-4 text-success" />
          ) : ready ? (
            <Switch aria-label="Use T3 Code" checked={false} onCheckedChange={onUse} />
          ) : undefined
        }
        onConnected={onUse}
      />
    </CardGroup>
  );
}

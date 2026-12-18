import {
  BRAND,
  MACHINE_NOTE_MAX,
  MachineTrust,
  SERVER_LAUNCHER_NAME,
  shareSessionsCommand,
  type Machine,
  type FleetResponse,
} from "@repo/contracts";
import { ChevronRightIcon, MinusIcon, PlusIcon, ServerIcon } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Switch } from "~/components/ui/switch";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { formatRelativeTimeLabel } from "~/lib/timestampFormat";
import { cn } from "~/lib/utils";
import {
  useCheckMachine,
  useCheckMachineReadiness,
  useConnectMachineT3,
  machineAnchor,
  useMachineFocus,
  useFleet,
  useRequestMachineUpdate,
  useSetMachineTrust,
  useUpdateMachine,
} from "~/state/fleet";
import { useJoinCode } from "~/state/joinCodes";
import { useSailMachines, useUpdateMachineLimits } from "~/state/sailFleet";
import { MACHINE_LIMIT_MAX, stepLimit } from "~/components/task/runOn.logic";
import { BlurInput } from "../BlurInput";
import { SettingsGroup, SettingsNote, SettingsSectionHeader, StatusDot } from "../settingsLayout";
import { AlwaysOnOffer } from "../serverMove/MoveServerSection";
import { AddCredentialDialog } from "../devices/AddCredentialDialog";
import { AddMachineDialog } from "./AddMachineDialog";
import { MachineBoardsPart } from "./MachineBoardsPart";
import { MachineProjectsPart } from "./MachineProjectsPart";
import { Callout, Hint, Part, ToneBadge } from "./parts";
import { RemoveMachineCallout } from "./RemoveMachine";
import { ThisComputerRow } from "./ThisComputerRow";
import { ReplaceMachineCallout, mayReplace } from "./ReplaceMachine";
import { ReadinessPart } from "./ReadinessPart";
import {
  TRUST_LEVELS,
  asSentence,
  confirmsTrust,
  machineSummary,
  t3Line,
  trustBadge,
  trustLine,
  versionLine,
} from "./fleet.logic";

/** What stands between the board and the machine, with the one thing to do about it. */
function ConnectionCallout({ machine }: { machine: Machine }) {
  const check = useCheckMachine();
  if (machine.connection === "unreachable") {
    return (
      <Callout tone="error">
        <p>
          <strong className="font-semibold">{machine.name} isn&apos;t connected right now.</strong>{" "}
          {machine.error ? `${asSentence(machine.error)} ` : ""}It connects again by itself once it is on and online.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" disabled={check.isPending} onClick={() => check.mutate(machine.id)}>
            {check.isPending ? "Trying…" : "Try now"}
          </Button>
          {machine.lastSeenAt ? <Hint>Last seen {formatRelativeTimeLabel(machine.lastSeenAt)}</Hint> : null}
        </div>
      </Callout>
    );
  }
  if (machine.connection === "revoked") {
    return (
      <Callout tone="warning">
        <p>
          <strong className="font-semibold">{machine.name}'s credential was revoked.</strong> To add it again, choose
          Add machine and run the <code className="font-mono text-xs">{SERVER_LAUNCHER_NAME} connect</code> command it
          shows on {machine.name}.
        </p>
      </Callout>
    );
  }
  if (machine.connection === "needs-update") {
    return (
      <Callout tone="warning">
        <p>
          <strong className="font-semibold">
            {machine.name} runs {machine.version ?? "a version"}, which this board ({BRAND.version}) can't talk to.
          </strong>{" "}
          Nothing is exchanged with it until it is updated. It carries on with the tasks it holds, and the board catches
          up afterwards.
        </p>
      </Callout>
    );
  }
  return null;
}

function VersionPart({ machine }: { machine: Machine }) {
  const update = useRequestMachineUpdate();
  const line = versionLine(machine, BRAND.version);
  const runs = machine.runsInFlight ?? 0;
  return (
    <Part title="Version">
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {line.badge ? <ToneBadge tone={line.badge.tone}>{line.badge.label}</ToneBadge> : null}
        <span className="min-w-0 break-words">{line.text}</span>
      </p>
      {line.action ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={update.isPending}
            onClick={() => update.mutate({ id: machine.id, now: line.action?.now ?? false })}
          >
            {line.action.label}
          </Button>
          {line.action.hint ? <Hint>{line.action.hint}</Hint> : null}
        </div>
      ) : null}
      {machine.platform ? (
        <Hint>
          {machine.platform}
          {runs > 0 ? ` · ${runs} run${runs === 1 ? "" : "s"} in flight` : ""}
        </Hint>
      ) : null}
    </Part>
  );
}

/**
 * Where a machine's pairing link comes from. T3 Code often runs there only because the desktop app started it over
 * SSH, so the steps start from the app, not from T3 Code installed on the machine.
 */
function MachinePairingHelp({ name }: { name: string }) {
  return (
    <>
      <ol className="list-decimal space-y-1 ps-4">
        <li>In the T3 Code desktop app, switch to {name}’s environment (an SSH-connected one counts).</li>
        <li>There, open Settings → Connections and create a link that allows “Operate tasks”.</li>
        <li>Paste it here and press Connect.</li>
      </ol>
      <p className="mt-2 text-muted-foreground">
        Or, on {name}, run <code className="font-mono whitespace-nowrap">t3 auth pairing create --ttl 10m</code> and
        paste the token it prints.
      </p>
      <p className="mt-2 text-muted-foreground">
        A T3 server the desktop app started over SSH stops when the app disconnects. To keep one running, run{" "}
        <code className="font-mono whitespace-nowrap">t3 service install</code> (or{" "}
        <code className="font-mono whitespace-nowrap">t3 up</code>) on {name}.
      </p>
    </>
  );
}

/** The machine's own T3 Code, where threads of the tasks it holds start, and connecting it from here. */
function T3Part({ machine }: { machine: Machine }) {
  const connect = useConnectMachineT3();
  const [value, setValue] = useState("");
  const [warning, setWarning] = useState<string | null>(null);
  const line = t3Line(machine);
  const inputId = useId();
  const submit = () => {
    const link = value.trim();
    if (!link || connect.isPending) return;
    setWarning(null);
    connect.mutate(
      { id: machine.id, value: link },
      {
        // The link is single use: it is cleared whether or not it worked.
        onSettled: () => setValue(""),
        onSuccess: (result) => setWarning(result.warning),
      },
    );
  };
  return (
    <Part
      title="T3 Code on the machine"
      info={line.connect ? <MachinePairingHelp name={machine.name} /> : undefined}
      infoLabel={`How to get a pairing link for ${machine.name}`}
    >
      <div className="flex items-start gap-2">
        {line.badge ? (
          <span className="shrink-0">
            <ToneBadge tone={line.badge.tone}>{line.badge.label}</ToneBadge>
          </span>
        ) : null}
        <p className="min-w-0 flex-1 pt-px text-xs break-words text-muted-foreground">{line.text}</p>
      </div>
      {line.connect ? (
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor={inputId} className="sr-only">
            Pairing link from T3 Code's environment for {machine.name}
          </label>
          <Input
            id={inputId}
            size="sm"
            type="password"
            className="min-w-0 flex-1 basis-40"
            placeholder="Pairing link or token"
            spellCheck={false}
            autoComplete="off"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && submit()}
          />
          <Button size="sm" variant="outline" disabled={!value.trim() || connect.isPending} onClick={submit}>
            {connect.isPending ? "Connecting…" : machine.t3?.state === "connected" ? "Connect again" : "Connect"}
          </Button>
        </div>
      ) : null}
      {connect.error ? (
        <Callout tone="error">
          <p className="break-words">{asSentence(connect.error.message)}</p>
        </Callout>
      ) : warning ? (
        <Callout tone="warning">
          <p className="break-words">{asSentence(warning)}</p>
        </Callout>
      ) : null}
    </Part>
  );
}

function IdentityPart({ machine }: { machine: Machine }) {
  const save = useUpdateMachine();
  const [confirming, setConfirming] = useState(false);
  const nameId = useId();
  const prefixId = useId();
  return (
    <Part title="Name">
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-1">
          <label htmlFor={nameId} className="text-xs font-medium text-foreground/80">
            Name
          </label>
          <BlurInput
            id={nameId}
            size="sm"
            value={machine.name}
            onSave={(name) => name.trim() && save.mutate({ id: machine.id, name: name.trim() })}
          />
        </div>
        <div className="flex min-w-0 flex-col gap-1">
          <label htmlFor={prefixId} className="text-xs font-medium text-foreground/80">
            Prefix
          </label>
          <BlurInput
            id={prefixId}
            size="sm"
            maxLength={3}
            disabled={machine.prefixFixed}
            title={machine.prefixFixed ? "Tasks are numbered with it, so it can't change" : undefined}
            value={machine.prefix}
            onSave={(prefix) => prefix.trim() && save.mutate({ id: machine.id, prefix: prefix.trim() })}
          />
        </div>
      </div>
      {confirming ? (
        <RemoveMachineCallout machine={machine} onCancel={() => setConfirming(false)} />
      ) : (
        <div>
          <Button size="sm" variant="destructive-outline" onClick={() => setConfirming(true)}>
            Remove from every board…
          </Button>
        </div>
      )}
    </Part>
  );
}

/**
 * On a machine that may be a new install of one the board has lost: taking that one's place, for who didn't do it in the
 * Add machine window. Two computers in contact that share a name are left alone.
 */
function ReplacePart({ machine, machines }: { machine: Machine; machines: readonly Machine[] }) {
  const [confirming, setConfirming] = useState(false);
  if (!mayReplace(machine)) return null;
  const old = machine.replaces;
  if (old.refusal && machines.find((m) => m.id === old.id)?.connection === "connected") return null;
  return (
    <Part title={`The old ${old.name}`}>
      {confirming ? (
        <ReplaceMachineCallout machine={machine} onCancel={() => setConfirming(false)} />
      ) : (
        <>
          <p className="text-xs text-muted-foreground">
            If this is the same computer as {old.name}, wiped or reinstalled, it can take that one&apos;s name, settings
            and tasks{old.refusal ? `, but not yet. ${old.refusal}` : "."}
          </p>
          {old.refusal ? null : (
            <div>
              <Button size="sm" variant="outline" onClick={() => setConfirming(true)}>
                Replace the old {old.name}…
              </Button>
            </div>
          )}
        </>
      )}
    </Part>
  );
}

/** What the user wants to remember of the machine when choosing where a task runs. */
function NotePart({ machine }: { machine: Machine }) {
  const save = useUpdateMachine();
  return (
    <Part title="Note">
      <BlurInput
        size="sm"
        aria-label={`Note on ${machine.name}`}
        maxLength={MACHINE_NOTE_MAX}
        placeholder="Shown when you pick where a task runs, e.g. strong GPU"
        value={machine.note ?? ""}
        onSave={(note) => save.mutate({ id: machine.id, note: note.trim() || null })}
      />
    </Part>
  );
}

/**
 * Share session history: whether the transcripts of the agent sessions that ran on the machine may be read from
 * elsewhere. Two switches, and either off refuses a read: this one, the board's, for every board; and the machine's own,
 * which only its owner sets, on the machine (`share-sessions`). The board shows the machine's as it last reported it.
 */
function SessionHistoryPart({ machine }: { machine: Machine }) {
  const save = useUpdateMachine();
  const id = useId();
  return (
    <Part title="History">
      <div className="flex items-center gap-2.5">
        <Switch
          id={id}
          size="sm"
          checked={machine.shareSessions}
          disabled={save.isPending}
          onCheckedChange={(shareSessions) => save.mutate({ id: machine.id, shareSessions })}
        />
        <label htmlFor={id} className="text-sm">
          Share session history with every board
        </label>
      </div>
      {machine.machineSharesSessions === false ? (
        <Hint>
          Off on the machine itself. Turn it on there:{" "}
          <code className="font-mono text-xs break-all">{shareSessionsCommand(true)}</code>
        </Hint>
      ) : null}
    </Part>
  );
}

/**
 * What the board does with the tasks the machine's agents create. The level belongs to the machine's credential, so
 * joining again or revoking it starts over at Ask (docs/features/cortex.md#machine-trust).
 */
function TrustPart({ machine }: { machine: Machine }) {
  const save = useSetMachineTrust();
  const [raising, setRaising] = useState(false);
  const info = (
    <ul className="flex flex-col gap-1.5">
      {TRUST_LEVELS.map((level) => (
        <li key={level.value}>
          <strong className="font-semibold">{level.label}:</strong> {level.line}
        </li>
      ))}
    </ul>
  );
  if (machine.trust === "self") {
    return (
      <Part title="Trust">
        <Hint>{trustLine("self")}</Hint>
      </Part>
    );
  }
  const set = (trust: MachineTrust) => save.mutate({ id: machine.id, trust }, { onSettled: () => setRaising(false) });
  return (
    <Part title="Trust" info={info} infoLabel="What each trust level does">
      <ToggleGroup
        aria-label={`How far ${machine.name} is trusted`}
        disabled={save.isPending}
        value={[machine.trust]}
        onValueChange={(next) => {
          const trust = MachineTrust.safeParse(next[0]);
          if (!trust.success || trust.data === machine.trust) return;
          if (confirmsTrust(machine.trust, trust.data)) setRaising(true);
          else set(trust.data);
        }}
      >
        {TRUST_LEVELS.map((level) => (
          <Toggle key={level.value} value={level.value}>
            {level.label}
          </Toggle>
        ))}
      </ToggleGroup>
      {raising ? (
        <Callout tone="warning">
          <p>
            <strong className="font-semibold">Give {machine.name} full trust?</strong> Its agents&apos; tasks are
            approved as they make them, and Sail starts a flagged one with no step of yours. Agents flag a task only
            when someone tells them to.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={save.isPending} onClick={() => set("full")}>
              Give full trust
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setRaising(false)}>
              Cancel
            </Button>
          </div>
        </Callout>
      ) : (
        <Hint>{trustLine(machine.trust)}</Hint>
      )}
    </Part>
  );
}

/**
 * How many of the board's tasks the machine runs at once, which the board stores and sends it. The Run on menu
 * changes the same limit.
 */
function LimitPart({ machine }: { machine: Machine }) {
  const limits = useSailMachines().data?.find((m) => m.id === machine.id)?.limits;
  const save = useUpdateMachineLimits(machine.id);
  if (!limits) return null;
  const value = limits.maxConcurrent;
  const step = (by: 1 | -1) => save.mutate({ maxConcurrent: stepLimit(value, by) });
  return (
    <Part title="Tasks at once">
      <div className="flex items-center gap-1.5">
        <Button
          size="icon-xs"
          variant="outline"
          aria-label={`Fewer tasks at once on ${machine.name}`}
          disabled={save.isPending || value <= 1}
          onClick={() => step(-1)}
        >
          <MinusIcon />
        </Button>
        <span className="w-6 text-center text-sm font-medium tabular-nums" aria-live="polite">
          {value}
        </span>
        <Button
          size="icon-xs"
          variant="outline"
          aria-label={`More tasks at once on ${machine.name}`}
          disabled={save.isPending || value >= MACHINE_LIMIT_MAX}
          onClick={() => step(1)}
        >
          <PlusIcon />
        </Button>
      </div>
    </Part>
  );
}

type MachineTab = "providers" | "boards" | "trust" | "machine";

const MACHINE_TABS: ReadonlyArray<{ value: MachineTab; label: string }> = [
  { value: "providers", label: "Providers" },
  { value: "boards", label: "Limits" },
  { value: "trust", label: "Trust" },
  { value: "machine", label: "Machine" },
];

function MachineRow({
  machine,
  machines,
  providersInUse,
  open,
  onToggle,
  onShown,
}: {
  machine: Machine;
  /** The whole Fleet, with the one it may be a new install of. */
  machines: readonly Machine[];
  providersInUse: FleetResponse["providersInUse"];
  open: boolean;
  onToggle: () => void;
  /** It was brought into view for the user: it stays open once the focus is gone. */
  onShown: () => void;
}) {
  const summary = machineSummary(machine, providersInUse);
  const [tab, setTab] = useState<MachineTab>("providers");
  const t3Ref = useRef<HTMLDivElement>(null);
  const checkReadiness = useCheckMachineReadiness();
  const connected = machine.connection === "connected";
  // Opened: check its status again, so the card isn't up to five minutes behind.
  useEffect(() => {
    if (open && connected) checkReadiness.mutate(machine.id);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- once per opening, not on every mutation state change
  }, [open, connected, machine.id]);
  const focused = useMachineFocus((state) => state.id === machine.id);
  // Sent here to connect this machine's T3 Code: bring that part into view, once. Settings scrolls to a whole card.
  useEffect(() => {
    if (!focused || !open) return;
    if (useMachineFocus.getState().part === "t3") {
      // T3 Code is on the Providers tab: a row left on another one shows it first, then this runs again.
      if (tab !== "providers") {
        // oxlint-disable-next-line react/set-state-in-effect -- answers a request from another page, once
        setTab("providers");
        return;
      }
      t3Ref.current?.scrollIntoView({ block: "center", behavior: "smooth" });
    }
    onShown();
    useMachineFocus.getState().focus(null);
  }, [focused, open, onShown, tab]);
  const trust = trustBadge(machine.trust);
  const facts = [summary.text, ...(machine.version ? [machine.version] : []), ...(trust ? [trust.label] : [])];
  return (
    <div id={machineAnchor(machine.id)} data-machine={machine.id} className="scroll-mt-4">
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="flex w-full min-w-0 items-center gap-2.5 px-3 py-2.5 text-start outline-none hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset sm:px-4"
      >
        <StatusDot tone={summary.tone} label={summary.text} />
        <span className="min-w-0 flex-1 truncate text-sm font-semibold" title={machine.name}>
          {machine.name}
        </span>
        <ChevronRightIcon
          aria-hidden
          className={cn("size-4 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")}
        />
      </button>
      {open ? (
        <div className="flex flex-col gap-3 border-t border-border/50 bg-background/40 px-3 py-3 text-sm sm:px-4">
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <span>{facts.join(" · ")}</span>
            {summary.badges.map((badge) => (
              <ToneBadge key={badge.label} tone={badge.tone}>
                {badge.label}
              </ToneBadge>
            ))}
          </p>
          {connected || machine.connection === "connecting" ? null : <ConnectionCallout machine={machine} />}
          <ToggleGroup
            aria-label={`About ${machine.name}`}
            className="max-w-full overflow-x-auto"
            value={[tab]}
            onValueChange={(next) => {
              const picked = MACHINE_TABS.find((t) => t.value === next[0]);
              if (picked) setTab(picked.value);
            }}
          >
            {MACHINE_TABS.map((t) => (
              <Toggle key={t.value} value={t.value}>
                {t.label}
              </Toggle>
            ))}
          </ToggleGroup>
          <div className="-mx-3 flex flex-col sm:-mx-4">
            {tab === "providers" ? (
              <>
                <div className="px-3 sm:px-4">
                  <ReadinessPart machine={machine} providersInUse={providersInUse} />
                </div>
                <MachineProjectsPart machine={machine} />
                <div ref={t3Ref} className="scroll-mt-4">
                  <T3Part machine={machine} />
                </div>
              </>
            ) : tab === "boards" ? (
              machine.boards ? (
                <MachineBoardsPart machine={machine} />
              ) : (
                <LimitPart machine={machine} />
              )
            ) : tab === "trust" ? (
              <>
                <TrustPart machine={machine} />
                <SessionHistoryPart machine={machine} />
              </>
            ) : (
              <>
                <ReplacePart machine={machine} machines={machines} />
                <NotePart machine={machine} />
                <VersionPart machine={machine} />
                <IdentityPart machine={machine} />
              </>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function MachineList({ data, onAdd }: { data: FleetResponse; onAdd: () => void }) {
  // What the user opened or closed; a machine they haven't touched opens by itself when it needs something.
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  // A machine the user was sent to opens, whatever they did with it before.
  const focused = useMachineFocus((state) => state.id);
  if (data.machines.length === 0) {
    return (
      <SettingsGroup>
        <div className="flex flex-col items-center gap-2 px-4 py-9 text-center">
          <ServerIcon className="size-5 text-muted-foreground" aria-hidden />
          <p className="text-sm font-semibold">No machines yet</p>
          <p className="max-w-md text-xs text-muted-foreground">Agents run on the computers you add here.</p>
          <Button id="server.fleet.add" size="sm" className="mt-1" onClick={() => onAdd()}>
            <PlusIcon /> Add machine
          </Button>
        </div>
      </SettingsGroup>
    );
  }
  return (
    <SettingsGroup>
      {data.machines.map((machine) => {
        const open =
          focused === machine.id || (toggled[machine.id] ?? machineSummary(machine, data.providersInUse).attention);
        return (
          <MachineRow
            key={machine.id}
            machine={machine}
            machines={data.machines}
            providersInUse={data.providersInUse}
            open={open}
            onToggle={() => setToggled((prev) => ({ ...prev, [machine.id]: !open }))}
            onShown={() => setToggled((prev) => ({ ...prev, [machine.id]: true }))}
          />
        );
      })}
    </SettingsGroup>
  );
}

/**
 * Settings › Server › Fleet: the computers the server runs tasks on, and the one place they are listed and added
 * (docs/features/fleet.md#the-fleet-page). One row per machine that opens to what it can do, its boards, trust and
 * name; a machine that needs something opens by itself.
 */
export function FleetSection() {
  const machines = useFleet();
  const [adding, setAdding] = useState(false);
  // A credential for a script, made instead of a code.
  const [byHand, setByHand] = useState(false);
  const join = useJoinCode();
  const data = machines.data;
  const open = () => {
    setAdding(true);
    // The code is there at once.
    join.make();
  };
  const close = () => {
    setAdding(false);
    join.close();
  };
  const empty = data ? data.machines.length === 0 : true;
  return (
    <section id="server.fleet.list" className="scroll-mt-4 space-y-2.5">
      <SettingsSectionHeader
        title="Fleet"
        headerAction={
          data && !empty ? (
            <Button id="server.fleet.add" size="xs" variant="outline" onClick={() => open()}>
              <PlusIcon /> Add machine
            </Button>
          ) : null
        }
      />
      {data ? <ThisComputerRow data={data} /> : null}
      <AlwaysOnOffer />
      {data ? (
        <MachineList data={data} onAdd={open} />
      ) : (
        <SettingsGroup>
          <SettingsNote>{machines.error ? machines.error.message : "Loading machines..."}</SettingsNote>
        </SettingsGroup>
      )}
      {data && adding ? (
        <AddMachineDialog
          data={data}
          join={join}
          onByHand={() => {
            close();
            setByHand(true);
          }}
          onClose={close}
        />
      ) : null}
      {byHand ? <AddCredentialDialog kind="runner" onClose={() => setByHand(false)} /> : null}
    </section>
  );
}

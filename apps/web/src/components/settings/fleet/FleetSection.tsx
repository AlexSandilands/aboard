import {
  BRAND,
  MACHINE_NOTE_MAX,
  SERVER_LAUNCHER_NAME,
  machineRouteLabel,
  type Machine,
  type MachineInstall,
  type FleetResponse,
} from "@repo/contracts";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CheckIcon,
  ChevronRightIcon,
  CircleDashedIcon,
  CircleIcon,
  MinusIcon,
  PlusIcon,
  ServerIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Spinner } from "~/components/ui/spinner";
import { formatRelativeTimeLabel } from "~/lib/timestampFormat";
import { cn } from "~/lib/utils";
import { useInCloud } from "~/state/queries";
import {
  useCheckMachine,
  useCheckMachineReadiness,
  useConnectMachineT3,
  useDismissMachineInstall,
  machineAnchor,
  useMachineFocus,
  useFleet,
  useRepairMachine,
  useRequestMachineUpdate,
  useUpdateMachine,
} from "~/state/fleet";
import { useJoinCode } from "~/state/joinCodes";
import { useSailMachines, useUpdateMachineLimits } from "~/state/sailFleet";
import { MACHINE_LIMIT_MAX, stepLimit } from "~/components/task/runOn.logic";
import { BlurInput } from "../BlurInput";
import { SettingsGroup, SettingsNote, SettingsSectionHeader, StatusDot } from "../settingsLayout";
import { AlwaysOnOffer } from "../serverMove/MoveServerSection";
import { AddMachineDialog } from "./AddMachineDialog";
import { MachineBoardsPart } from "./MachineBoardsPart";
import { MachineProjectsPart } from "./MachineProjectsPart";
import { Callout, Hint, Part, ToneBadge } from "./parts";
import { RemoveMachineCallout } from "./RemoveMachine";
import { ThisComputerRow } from "./ThisComputerRow";
import { ReplaceMachineCallout, mayReplace } from "./ReplaceMachine";
import { ConnectSummary, ReadinessPart } from "./ReadinessPart";
import { asSentence, directRouteFrom, machineSummary, moveRoute, t3Line, untilLabel, versionLine } from "./fleet.logic";

/** What stands between the board and the machine, with the one thing to do about it. */
function ConnectionCallout({ machine }: { machine: Machine }) {
  const check = useCheckMachine();
  const repair = useRepairMachine();
  const [code, setCode] = useState("");
  if (machine.connection === "unreachable") {
    return (
      <Callout tone="error">
        <p>
          <strong className="font-semibold">No route to {machine.name} works right now.</strong>{" "}
          {machine.error ? `${asSentence(machine.error)} ` : ""}The board keeps trying; the machine carries on with its
          tasks meanwhile.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="xs" variant="outline" disabled={check.isPending} onClick={() => check.mutate(machine.id)}>
            {check.isPending ? "Trying…" : "Try now"}
          </Button>
          {machine.lastSeenAt ? <Hint>Last seen {formatRelativeTimeLabel(machine.lastSeenAt)}</Hint> : null}
        </div>
      </Callout>
    );
  }
  if (machine.connection === "unpaired") {
    const pair = () =>
      code.trim() && repair.mutate({ id: machine.id, code: code.trim() }, { onSuccess: () => setCode("") });
    return (
      <Callout tone="warning">
        <p>
          <strong className="font-semibold">{machine.name} no longer accepts this board.</strong> On the machine, run{" "}
          <code className="font-mono text-xs">{SERVER_LAUNCHER_NAME} pair</code> and enter the code it prints.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Input
            size="sm"
            className="w-44"
            aria-label="Pairing code"
            placeholder="XXXX-XXXX-XXXX"
            spellCheck={false}
            autoComplete="off"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && pair()}
          />
          <Button size="xs" disabled={!code.trim() || repair.isPending} onClick={pair}>
            Pair
          </Button>
        </div>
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
            size="xs"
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
          <Button size="xs" disabled={!value.trim() || connect.isPending} onClick={submit}>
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

/** `asOf`: when the list was read, which a failed route's next try is counted from. */
function RoutesPart({ machine, asOf }: { machine: Machine; asOf: number }) {
  const save = useUpdateMachine();
  const [adding, setAdding] = useState(false);
  const [address, setAddress] = useState("");
  const route = directRouteFrom(address);
  const setRoutes = (routes: Machine["routes"]) => save.mutate({ id: machine.id, routes });
  const add = () => {
    if (!route) return;
    setRoutes([...machine.routes, route]);
    setAdding(false);
    setAddress("");
  };
  return (
    <Part
      title="Routes"
      action={
        adding ? null : (
          <Button size="xs" variant="ghost" onClick={() => setAdding(true)}>
            <PlusIcon /> Add route
          </Button>
        )
      }
    >
      <ol className="flex flex-col">
        {machine.routes.map((r, i) => {
          const state = machine.routeStates[i];
          const label = machineRouteLabel(r);
          return (
            <li key={label} className="flex min-w-0 items-center gap-2 py-1">
              <span className="w-4 shrink-0 text-end text-xs text-muted-foreground tabular-nums">{i + 1}</span>
              <div className="min-w-0 flex-1">
                <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span
                    className={
                      r.kind === "socket"
                        ? "min-w-0 text-xs first-letter:uppercase"
                        : "min-w-0 font-mono text-xs break-all"
                    }
                  >
                    {label}
                  </span>
                  {state?.status === "active" ? <ToneBadge tone="success">In use</ToneBadge> : null}
                  {state?.status === "standby" ? <Badge variant="outline">Standby</Badge> : null}
                  {state?.status === "connecting" ? <ToneBadge tone="info">Trying</ToneBadge> : null}
                  {state?.status === "failed" ? <ToneBadge tone="error">Failed</ToneBadge> : null}
                </span>
                {state?.status === "failed" ? (
                  <p className="text-xs break-words text-muted-foreground">
                    {state.error ? `${asSentence(state.error)} ` : ""}Next try in {untilLabel(state.retryAt, asOf)}.
                  </p>
                ) : null}
              </div>
              <div className="flex shrink-0 items-center">
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={`Move ${label} up`}
                  disabled={i === 0 || save.isPending}
                  onClick={() => setRoutes(moveRoute(machine.routes, i, -1))}
                >
                  <ArrowUpIcon />
                </Button>
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={`Move ${label} down`}
                  disabled={i === machine.routes.length - 1 || save.isPending}
                  onClick={() => setRoutes(moveRoute(machine.routes, i, 1))}
                >
                  <ArrowDownIcon />
                </Button>
                {r.kind === "socket" ? null : (
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={`Remove ${label}`}
                    disabled={machine.routes.length === 1 || save.isPending}
                    onClick={() => setRoutes(machine.routes.filter((_, at) => at !== i))}
                  >
                    <XIcon />
                  </Button>
                )}
              </div>
            </li>
          );
        })}
      </ol>
      {adding ? (
        <div className="flex flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <Input
              size="sm"
              autoFocus
              className="min-w-0 flex-1 sm:max-w-80"
              aria-label="Route address"
              placeholder="http://100.101.102.103:4318"
              spellCheck={false}
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && add()}
            />
            <Button size="xs" disabled={!route} onClick={add}>
              Add
            </Button>
            <Button size="xs" variant="ghost" onClick={() => setAdding(false)}>
              Cancel
            </Button>
          </div>
          <Hint>The machine's Tailscale address or name with its port, or an https URL.</Hint>
        </div>
      ) : null}
      <Hint>
        Tried in this order. The board falls to the next when one stops working and moves back when it returns.
      </Hint>
    </Part>
  );
}

function IdentityPart({ machine }: { machine: Machine }) {
  const save = useUpdateMachine();
  const [confirming, setConfirming] = useState(false);
  const nameId = useId();
  const prefixId = useId();
  return (
    <Part title="Name and prefix">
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
            value={machine.prefix}
            onSave={(prefix) => prefix.trim() && save.mutate({ id: machine.id, prefix: prefix.trim() })}
          />
          <Hint>
            {machine.prefixFixed
              ? `Tasks are numbered with it (#${machine.prefix}7), so it can't change any more.`
              : `Numbers tasks made on the machine while the board is away: #${machine.prefix}7.`}
          </Hint>
        </div>
      </div>
      {confirming ? (
        <RemoveMachineCallout machine={machine} onCancel={() => setConfirming(false)} />
      ) : (
        <div>
          <Button size="xs" variant="destructive-outline" onClick={() => setConfirming(true)}>
            Remove machine…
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
              <Button size="xs" variant="outline" onClick={() => setConfirming(true)}>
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
        placeholder="e.g. strong GPU"
        value={machine.note ?? ""}
        onSave={(note) => save.mutate({ id: machine.id, note: note.trim() || null })}
      />
      <Hint>Shown beside {machine.name} when you choose where a task runs.</Hint>
    </Part>
  );
}

/**
 * On a cloud board: how many of its tasks the machine runs at once, which the board stores and sends it. The Run on
 * menu changes the same limit. A local board has it among Sail's limits.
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
      <Hint>
        How many of Sail&apos;s agent runs {machine.name} has open at once. {machine.name} follows it as soon as it can
        be reached.
      </Hint>
    </Part>
  );
}

function MachineRow({
  machine,
  machines,
  providersInUse,
  open,
  asOf,
  onToggle,
  onShown,
}: {
  machine: Machine;
  /** The whole Fleet, with the one it may be a new install of. */
  machines: readonly Machine[];
  providersInUse: FleetResponse["providersInUse"];
  open: boolean;
  asOf: number;
  onToggle: () => void;
  /** It was brought into view for the user: it stays open once the focus is gone. */
  onShown: () => void;
}) {
  const summary = machineSummary(machine, providersInUse);
  const inCloud = useInCloud();
  const t3Ref = useRef<HTMLDivElement>(null);
  const readyRef = useRef<HTMLDivElement>(null);
  const checkReadiness = useCheckMachineReadiness();
  const connected = machine.connection === "connected";
  // Opened: check the ssh login and the status again, so the card isn't up to five minutes behind.
  useEffect(() => {
    if (open && connected) checkReadiness.mutate(machine.id);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- once per opening, not on every mutation state change
  }, [open, connected, machine.id]);
  const focused = useMachineFocus((state) => state.id === machine.id);
  // Sent here to connect this machine's T3 Code: bring that part into view, once. Settings scrolls to a whole card.
  useEffect(() => {
    if (!focused || !open) return;
    if (useMachineFocus.getState().part === "t3")
      t3Ref.current?.scrollIntoView({ block: "center", behavior: "smooth" });
    onShown();
    useMachineFocus.getState().focus(null);
  }, [focused, open, onShown]);
  return (
    <div id={machineAnchor(machine.id)} data-machine={machine.id} className="scroll-mt-4">
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="flex w-full min-w-0 items-center gap-2.5 px-3 py-2.5 text-start outline-none hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset sm:px-4"
      >
        {/* Everything but the chevron wraps, so on a narrow screen the chevron stays on the first line. */}
        <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5 gap-y-1.5">
          <StatusDot tone={summary.tone} label={summary.text} />
          <span className="text-sm font-semibold">{machine.name}</span>
          <span
            title="Prefix"
            className="rounded border border-input px-1 font-mono text-[11px] leading-4 text-foreground/70"
          >
            #{machine.prefix}
          </span>
          <span className="min-w-0 text-xs text-muted-foreground">{summary.text}</span>
          {machine.note ? <span className="min-w-0 text-xs break-words text-foreground/75">{machine.note}</span> : null}
          <span className="ms-auto flex flex-wrap items-center justify-end gap-1.5 max-sm:ms-4 max-sm:w-full max-sm:justify-start">
            {summary.badges.map((badge) => (
              <ToneBadge key={badge.label} tone={badge.tone}>
                {badge.label}
              </ToneBadge>
            ))}
            {machine.version ? <Badge variant="outline">{machine.version}</Badge> : null}
          </span>
        </span>
        <ChevronRightIcon
          aria-hidden
          className={cn("size-4 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")}
        />
      </button>
      {open ? (
        <div className="border-t border-border/50 bg-background/40 text-sm">
          {machine.connection === "connected" || machine.connection === "connecting" ? null : (
            <div className="px-3 pt-3 sm:px-4">
              <ConnectionCallout machine={machine} />
            </div>
          )}
          <ConnectSummary
            machine={machine}
            providersInUse={providersInUse}
            onShowAll={() => readyRef.current?.scrollIntoView({ block: "center", behavior: "smooth" })}
          />
          <ReplacePart machine={machine} machines={machines} />
          <NotePart machine={machine} />
          {inCloud && !machine.boards ? <LimitPart machine={machine} /> : null}
          <MachineBoardsPart machine={machine} />
          <VersionPart machine={machine} />
          <MachineProjectsPart machine={machine} />
          <ReadinessPart machine={machine} providersInUse={providersInUse} anchorRef={readyRef} />
          <div ref={t3Ref} className="scroll-mt-4">
            <T3Part machine={machine} />
          </div>
          <RoutesPart machine={machine} asOf={asOf} />
          <IdentityPart machine={machine} />
        </div>
      ) : null}
    </div>
  );
}

const STEP_ICONS = {
  done: <CheckIcon className="size-3.5 text-success" />,
  running: <Spinner className="size-3.5" />,
  failed: <XIcon className="size-3.5 text-destructive-foreground" />,
  pending: <CircleIcon className="size-3.5 text-muted-foreground/40" />,
} as const;

/** An install over SSH, where the machine will appear: its steps, and what failed. */
function InstallRow({ install, onRetry }: { install: MachineInstall; onRetry: () => void }) {
  const dismiss = useDismissMachineInstall();
  const failed = install.status === "failed";
  return (
    <div className="flex flex-col gap-2.5 px-3 py-3 text-sm sm:px-4">
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
        {failed ? (
          <StatusDot tone="danger" label="Install failed" />
        ) : (
          <CircleDashedIcon className="size-3.5 text-info-foreground" />
        )}
        <span className="font-semibold">{install.target}</span>
        <span className="text-xs text-muted-foreground">{failed ? "Install failed" : "Installing the runner…"}</span>
      </div>
      <ol className="flex flex-col gap-1">
        {install.steps.map((step) => (
          <li
            key={step.key}
            className={cn(
              "flex items-center gap-2 text-xs",
              step.status === "pending" && "text-muted-foreground/70",
              step.status === "done" && "text-muted-foreground",
              step.status === "running" && "font-medium text-foreground",
              step.status === "failed" && "font-medium text-destructive-foreground",
            )}
          >
            {STEP_ICONS[step.status]}
            {step.label}
          </li>
        ))}
      </ol>
      {failed ? (
        <Callout tone="error">
          <p className="break-words">{install.error}</p>
          <div className="flex flex-wrap gap-2">
            <Button size="xs" variant="outline" onClick={onRetry}>
              Try again
            </Button>
            <Button size="xs" variant="ghost" disabled={dismiss.isPending} onClick={() => dismiss.mutate(install.id)}>
              Dismiss
            </Button>
          </div>
        </Callout>
      ) : null}
      {install.log.trim() ? (
        <pre className="max-h-40 overflow-auto rounded-lg border border-border/60 bg-muted/40 px-2.5 py-2 font-mono text-[11px] leading-5 text-foreground/80">
          {install.log.trim()}
        </pre>
      ) : null}
    </div>
  );
}

function MachineList({ data, asOf, onAdd }: { data: FleetResponse; asOf: number; onAdd: (target?: string) => void }) {
  const inCloud = useInCloud();
  // What the user opened or closed; a machine they haven't touched opens by itself when it needs something.
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  // A machine the user was sent to opens, whatever they did with it before.
  const focused = useMachineFocus((state) => state.id);
  // A finished install is the machine below it.
  const installs = data.installs.filter((install) => install.status !== "done");
  if (data.machines.length === 0 && installs.length === 0) {
    return (
      <SettingsGroup>
        <div className="flex flex-col items-center gap-2 px-4 py-9 text-center">
          <ServerIcon className="size-5 text-muted-foreground" aria-hidden />
          <p className="text-sm font-semibold">No machines yet</p>
          <p className="max-w-md text-xs text-muted-foreground">
            {inCloud
              ? "Agents run on your own computers, which connect to this board by themselves. Add the one your agents work on to start tasks from here."
              : "Add a server or a second computer to run tasks on. The task stays on this board; its agents run there, and keep going when this machine is off."}
          </p>
          <Button id="integrations.fleet.add" size="sm" className="mt-1" onClick={() => onAdd()}>
            <PlusIcon /> Add machine
          </Button>
        </div>
      </SettingsGroup>
    );
  }
  return (
    <SettingsGroup>
      {installs.map((install) => (
        <InstallRow key={install.id} install={install} onRetry={() => onAdd(install.target)} />
      ))}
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
            asOf={asOf}
            onToggle={() => setToggled((prev) => ({ ...prev, [machine.id]: !open }))}
            onShown={() => setToggled((prev) => ({ ...prev, [machine.id]: true }))}
          />
        );
      })}
    </SettingsGroup>
  );
}

/**
 * Settings › Integrations › Fleet: the other computers this board runs tasks on
 * (docs/features/fleet.md#the-fleet-page). One row per machine that opens to its version, logins,
 * routes and name; a machine that needs something opens by itself.
 */
export function FleetSection() {
  const inCloud = useInCloud();
  const machines = useFleet();
  // `null`: closed. A string prefills the SSH destination, for trying a failed install again.
  const [adding, setAdding] = useState<string | null>(null);
  const join = useJoinCode();
  const open = (target = "") => {
    setAdding(target);
    if (inCloud) join.make();
  };
  const close = () => {
    setAdding(null);
    join.close();
  };
  const data = machines.data;
  const empty = data ? data.machines.length === 0 && data.installs.every((i) => i.status === "done") : true;
  return (
    <section id="integrations.fleet.list" className="scroll-mt-4 space-y-2.5">
      <SettingsSectionHeader
        title="Fleet"
        headerAction={
          data && !empty ? (
            <Button id="integrations.fleet.add" size="xs" variant="outline" onClick={() => open()}>
              <PlusIcon /> Add machine
            </Button>
          ) : null
        }
      />
      {data && inCloud ? <ThisComputerRow data={data} /> : null}
      {inCloud ? <AlwaysOnOffer /> : null}
      {data ? (
        <MachineList data={data} asOf={machines.dataUpdatedAt} onAdd={open} />
      ) : (
        <SettingsGroup>
          <SettingsNote>{machines.error ? machines.error.message : "Loading machines..."}</SettingsNote>
        </SettingsGroup>
      )}
      {data && adding !== null ? (
        <AddMachineDialog key={adding} data={data} inCloud={inCloud} join={join} target={adding} onClose={close} />
      ) : null}
    </section>
  );
}

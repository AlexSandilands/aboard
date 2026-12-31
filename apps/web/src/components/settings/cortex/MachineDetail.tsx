// One machine's settings: how it is, a handful of settings, where the rest lives, and Remove. The same panel under the
// map and beside the list (docs/features/fleet.md#the-cortex-page).
import { type Machine, MACHINE_NOTE_MAX, MachineTrust, shareSessionsCommand, TakesWork } from "@repo/contracts";
import { ArrowRightIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { HueSwatches } from "~/components/labels/HueSwatches";
import { machineTone } from "~/components/sessions/machineTone";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { ConfirmDialog } from "~/components/task/ConfirmDialog";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { Select, SelectButton, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "~/components/ui/select";
import { Switch } from "~/components/ui/switch";
import {
  machineAnchor,
  useMachineProjects,
  useRemoveMachine,
  useSetMachineTrust,
  useSetPassesOnYes,
  useUpdateMachine,
} from "~/state/fleet";
import { useDevices, useSetCanManage } from "~/state/devices";
import { formatRelativeTimeLabel } from "~/lib/timestampFormat";
import { cn } from "~/lib/utils";
import { useSailMachines, useUpdateMachineLimits } from "~/state/sailFleet";
import { DetailBody, DetailHeader, DetailSection } from "../agents/SplitCard";
import { confirmsTrust, plural, removeMachineText, t3Line, TRUST_LEVELS } from "../fleet/fleet.logic";
import { countFailingChecks } from "../projects/projectChecklist.logic";
import { BlurInput } from "../shell/BlurInput";
import { useOpenSettings } from "../shell/settingsNavigation";
import {
  CommandSnippet,
  SettingResetButton,
  SETTINGS_TEXT_WIDTH,
  SettingsLink,
  SettingsRow,
} from "../shell/settingsLayout";
import { ConnectT3Dialog } from "./ConnectT3Dialog";
import { KeepConnectedSection } from "./KeepConnectedSection";
import { MachineTile } from "./look";
import { foldersLine, osName, signedInLine, TAKES_WORK } from "./machines.logic";
import { MachineStatus } from "./MachineStatus";
import { type CortexServer, useIsThisComputer } from "./useCortex";

export function MachineDetail({
  machine,
  server,
  several,
  connectingT3,
  onConnectT3,
  onAdd,
  back,
}: {
  machine: Machine;
  server: CortexServer;
  /** Whether it is one of several machines, which Agents at once could differ between. */
  several: boolean;
  /** Whether the window that connects its T3 Code is open. */
  connectingT3: boolean;
  onConnectT3: (open: boolean) => void;
  onAdd: (() => void) | null;
  back?: ReactNode;
}) {
  const here = useIsThisComputer(machine);
  const running = machine.connection === "connected" ? (machine.agentsAtWork ?? 0) : 0;
  const facts = [osName(machine), machine.version, running > 0 ? `${plural(running, "agent")} running` : null];
  return (
    <div id={machineAnchor(machine.id)} className="scroll-mt-4">
      <DetailBody>
        {back}
        <DetailHeader
          icon={<MachineTile kind={machine.kind ?? "server"} large />}
          title={machine.name}
          subtitle={facts.filter(Boolean).join(" · ")}
          actions={here ? <Badge variant="info">This computer</Badge> : null}
        />
        <MachineStatus
          machine={machine}
          providersInUse={server.providersInUse}
          onAdd={onAdd}
          onConnectT3={() => onConnectT3(true)}
        />
        <EditingControls>
          <MachineSettings machine={machine} several={several} here={here} />
        </EditingControls>
        {here ? <KeepConnectedSection /> : null}
        <OnThisMachine machine={machine} server={server} onConnectT3={() => onConnectT3(true)} />
        {/* This computer's own runner is part of the server: it would join again as the server next starts. */}
        {machine.trust === "self" ? null : (
          <EditingControls>
            <RemoveMachine machine={machine} />
          </EditingControls>
        )}
      </DetailBody>
      {connectingT3 ? <ConnectT3Dialog machine={machine} onClose={() => onConnectT3(false)} /> : null}
    </div>
  );
}

// --- Its settings ---

/** The machine's letter as its cards have it, which opens the swatches. */
function ColorPicker({ machine, onPick }: { machine: Machine; onPick: (hue: number) => void }) {
  const [open, setOpen] = useState(false);
  const tone = machineTone(machine.color);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={<SelectButton size="sm" className="w-auto min-w-0" aria-label={`Colour of ${machine.name}`} />}
      >
        <span
          aria-hidden
          style={tone.style}
          className={cn(
            "flex h-4.5 w-fit items-center rounded-[5px] px-1.5 font-mono text-xs font-bold",
            tone.fill,
            tone.ink,
          )}
        >
          {machine.prefix}
        </span>
      </PopoverTrigger>
      <PopoverPopup align="end" padding="compact">
        <div className="w-52 py-1">
          <HueSwatches
            hue={machine.color}
            onPick={(hue) => {
              onPick(hue);
              setOpen(false);
            }}
          />
        </div>
      </PopoverPopup>
    </Popover>
  );
}

function MachineSettings({ machine, several, here }: { machine: Machine; several: boolean; here: boolean }) {
  const update = useUpdateMachine();
  const save = (change: Omit<Parameters<typeof update.mutate>[0], "id">) =>
    update.mutate({ id: machine.id, ...change });
  const saveText = (change: { name: string } | { note: string | null }) =>
    update.mutateAsync({ id: machine.id, ...change });
  const offThere = machine.machineSharesSessions === false;
  return (
    <DetailSection title="Settings">
      <SettingsRow
        title="Name"
        control={
          <BlurInput
            aria-label="Machine name"
            size="sm"
            className={SETTINGS_TEXT_WIDTH}
            value={machine.name}
            onSave={(name) => (name.trim() ? saveText({ name: name.trim() }) : false)}
          />
        }
      />
      <SettingsRow
        title="Colour"
        description="Marks its tasks on the board, and its Sail runs and usage."
        control={<ColorPicker machine={machine} onPick={(color) => save({ color })} />}
      />
      <SettingsRow
        title="Note"
        description="What it's good for. You and your agents see it when picking a machine."
        control={
          <BlurInput
            spellCheck
            aria-label="Note"
            size="sm"
            className={SETTINGS_TEXT_WIDTH}
            maxLength={MACHINE_NOTE_MAX}
            placeholder="Dedicated GPU"
            value={machine.note ?? ""}
            onSave={(note) => saveText({ note: note.trim() || null })}
          />
        }
      />
      <SettingsRow
        title="Takes new work"
        description={TAKES_WORK.find((o) => o.value === machine.takesWork)!.line}
        control={
          <Select
            items={TAKES_WORK}
            value={machine.takesWork}
            onValueChange={(next) => {
              const picked = TakesWork.safeParse(next);
              if (picked.success && picked.data !== machine.takesWork) save({ takesWork: picked.data });
            }}
          >
            <SelectTrigger size="sm" className={SETTINGS_TEXT_WIDTH} aria-label="Takes new work">
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              {TAKES_WORK.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      <AgentsAtOnce machineId={machine.id} several={several} />
      {machine.trust === "self" ? null : <TasksItCreates machine={machine} trust={machine.trust} />}
      <PassesOnYes machine={machine} />
      <SettingsRow
        title="Share session history"
        description="Lets agents on other machines read past sessions here, such as when a task moves to them."
        status={
          offThere ? (
            <span className="block space-y-1.5">
              <span className="block">Turned off on the machine itself. To allow it, run this there:</span>
              <CommandSnippet command={shareSessionsCommand(true)} />
            </span>
          ) : null
        }
        control={
          <Switch
            aria-label="Share session history"
            checked={machine.shareSessions && !offThere}
            disabled={offThere}
            onCheckedChange={(shareSessions) => save({ shareSessions })}
          />
        }
      />
      <AppManages instanceId={machine.instanceId} here={here} />
    </DetailSection>
  );
}

/**
 * "Can manage Cortex" (ADR 0051), for the desktop app on the machine: the app says which runner is beside it, and nothing
 * checks that, so the row says it is the app's word and names the device it changes. One row an app, as two of its
 * sign-ins can be from there. Nothing where no app is signed in.
 */
function AppManages({ instanceId, here }: { instanceId: string | null; here: boolean }) {
  const { data } = useDevices();
  const set = useSetCanManage();
  if (!data || instanceId === null) return null;
  return data.devices
    .filter((device) => device.kind === "browser" && device.appOf === instanceId)
    .map((device) => {
      const current = device.id === data.current;
      return (
        <SettingsRow
          key={device.id}
          title="Can manage Cortex"
          description={
            current
              ? "You're using it now. Turn it off from another device."
              : `You can change these Server settings from the app ${here ? "here" : "on this computer"}. Its agents never can.`
          }
          status={`${device.name}, which says it runs here. Signed in ${formatRelativeTimeLabel(device.createdAt)}.`}
          control={
            <Switch
              aria-label={`${device.name} can manage Cortex`}
              checked={device.canManage}
              disabled={current}
              onCheckedChange={(canManage) => set.mutate({ id: device.id, canManage })}
            />
          }
        />
      );
    });
}

/**
 * How many agents it runs at once: Agent controls' number, unless it has one of its own. The only machine has no need of
 * one, but shows one it still has, so it can be reset.
 */
function AgentsAtOnce({ machineId, several }: { machineId: string; several: boolean }) {
  const machine = useSailMachines().data?.find((m) => m.id === machineId);
  const save = useUpdateMachineLimits(machineId);
  const own = machine?.ownLimits.includes("maxConcurrent");
  if (!machine || (!several && !own)) return null;
  const { limits } = machine;
  return (
    <SettingsRow
      title="Agents at once"
      description={
        own ? (
          "Only for this machine."
        ) : (
          <>
            The number for every machine, from <SettingsLink to="sail.limits">Agent controls</SettingsLink>. Change it
            here for this one only.
          </>
        )
      }
      resetAction={
        own ? (
          <SettingResetButton
            label="Agents at once"
            to="the number for every machine"
            onClick={() => save.mutate({ maxConcurrent: null })}
          />
        ) : undefined
      }
      control={
        <BlurInput
          key={limits.maxConcurrent}
          aria-label="Agents at once"
          size="sm"
          type="number"
          min={1}
          max={10}
          className="@min-[32rem]/settings-row:w-24"
          inputMode="numeric"
          value={String(limits.maxConcurrent)}
          onSave={(text) => {
            const n = Number(text);
            if (!Number.isInteger(n) || n < 1 || n > 10 || n === limits.maxConcurrent) return false;
            return save.mutateAsync({ maxConcurrent: n });
          }}
        />
      }
    />
  );
}

/** What becomes of the tasks its agents create: its level of trust (docs/features/cortex.md#machine-trust). */
function TasksItCreates({ machine, trust }: { machine: Machine; trust: MachineTrust }) {
  const save = useSetMachineTrust();
  const [raising, setRaising] = useState(false);
  const set = (next: MachineTrust) => save.mutate({ id: machine.id, trust: next });
  return (
    <SettingsRow
      title="Tasks its agents create"
      description={TRUST_LEVELS.find((level) => level.value === trust)!.line}
      control={
        <Select
          items={TRUST_LEVELS}
          value={trust}
          onValueChange={(next) => {
            const picked = MachineTrust.safeParse(next);
            if (!picked.success || picked.data === trust) return;
            if (confirmsTrust(trust, picked.data)) setRaising(true);
            else set(picked.data);
          }}
        >
          <SelectTrigger size="sm" className={SETTINGS_TEXT_WIDTH} aria-label="Tasks its agents create">
            <SelectValue />
          </SelectTrigger>
          <SelectPopup>
            {TRUST_LEVELS.map((level) => (
              <SelectItem key={level.value} value={level.value}>
                {level.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    >
      <ConfirmDialog
        open={raising}
        onOpenChange={setRaising}
        title={`Let tasks from ${machine.name} start by themselves?`}
        description="Sail will start the tasks its agents flag, with no step of yours. Agents only flag a task when someone tells them to."
        confirmLabel="Let them start"
        onConfirm={() => set("full")}
      />
    </SettingsRow>
  );
}

/** Whether its agents may record a yes said to them in a chat (docs/features/cortex.md#a-yes-passed-on, ADR 0056). */
function PassesOnYes({ machine }: { machine: Machine }) {
  const save = useSetPassesOnYes();
  return (
    <SettingsRow
      title="Agents here can pass on your yes"
      description="Tell an agent here to start a task or change a setting, and it does so with your yes. The board takes the agent's word for it, and agents Sail starts here can do it too. You're notified each time."
      control={
        <Switch
          aria-label="Agents here can pass on your yes"
          checked={machine.passesOnYes}
          onCheckedChange={(passesOnYes) => save.mutate({ id: machine.id, passesOnYes })}
        />
      }
    />
  );
}

// --- What is on it, and set elsewhere ---

function OnThisMachine({
  machine,
  server,
  onConnectT3,
}: {
  machine: Machine;
  server: CortexServer;
  onConnectT3: () => void;
}) {
  const openSettings = useOpenSettings();
  const projects = useMachineProjects(machine.id).data;
  const t3 = t3Line(machine);
  const usesT3 = server.providersInUse?.includes("t3-code") ?? true;
  return (
    <DetailSection title="On this machine">
      <Elsewhere
        title="Providers"
        line={signedInLine(machine, server.providersInUse)}
        onOpen={() => openSettings("agents.providers")}
      />
      <Elsewhere
        title="Projects"
        line={foldersLine(projects, countFailingChecks(projects?.projects ?? []))}
        onOpen={() => openSettings("projects")}
      />
      {usesT3 && t3.connect && t3.badge ? (
        <Elsewhere title="T3 Code" line={t3.badge.label} onOpen={onConnectT3} />
      ) : null}
    </DetailSection>
  );
}

const Elsewhere = ({ title, line, onOpen }: { title: string; line: string; onOpen: () => void }) => (
  <button
    type="button"
    onClick={onOpen}
    className="group flex w-full cursor-pointer items-center gap-3 px-3 py-3 text-start outline-none first:rounded-t-xl last:rounded-b-xl hover:bg-muted/25 focus-visible:bg-muted/25 sm:px-4"
  >
    <span className="text-sm font-medium text-foreground">{title}</span>
    <span className="ms-auto min-w-0 truncate text-xs text-muted-foreground">{line}</span>
    <ArrowRightIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground group-hover:text-foreground" />
  </button>
);

function RemoveMachine({ machine }: { machine: Machine }) {
  const remove = useRemoveMachine();
  const [asking, setAsking] = useState(false);
  return (
    <DetailSection title="Remove">
      <SettingsRow
        title="Remove this machine"
        description="Cortex stops sending it work. Nothing is uninstalled there."
        control={
          <Button size="sm" variant="destructive-outline" onClick={() => setAsking(true)}>
            Remove…
          </Button>
        }
      >
        <ConfirmDialog
          open={asking}
          onOpenChange={setAsking}
          title={`Remove ${machine.name}?`}
          description={`It's removed from every board. ${removeMachineText(machine)}`}
          confirmLabel="Remove machine"
          onConfirm={() => remove.mutateAsync(machine.id)}
        />
      </SettingsRow>
    </DetailSection>
  );
}

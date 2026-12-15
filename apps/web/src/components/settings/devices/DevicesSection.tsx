import { SIGN_OUT_PATH, type DeviceList, type ListedDevice, type SignInKind } from "@repo/contracts";
import { BotIcon, ChevronDownIcon, PencilIcon, PlusIcon, ServerIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { useNow } from "~/hooks/useNow";
import { useDevices, useRenameDevice, useRevokeDevice, useSignOutOthers } from "~/state/devices";
import { machineAnchor, useFleet, useMachineFocus } from "~/state/fleet";
import { useJoinCode } from "~/state/joinCodes";
import { useSessionInfo } from "~/state/queries";
import { AddMachineDialog } from "../fleet/AddMachineDialog";
import { Callout, Part, ToneBadge } from "../fleet/parts";
import { SettingsGroup, SettingsNote, SettingsSectionHeader, StatusDot } from "../settingsLayout";
import { useOpenSettings } from "../settingsNavigation";
import { AddCredentialDialog } from "./AddCredentialDialog";
import { deviceGroups, deviceView, isWaiting, revokeQuestion } from "./devices.logic";
import { PasskeysPart, SignInPart } from "./SignInPart";

/** Shows the machine on its card in the Fleet, where it is renamed, replaced and removed. */
function useOpenMachine() {
  const openSettings = useOpenSettings();
  return (id: string) => {
    useMachineFocus.getState().focus(id, "card");
    openSettings(machineAnchor(id));
  };
}

/** The name as a field, saved with Enter or on leaving it. Escape leaves it as it was. */
function RenameField({ device, onDone }: { device: ListedDevice; onDone: () => void }) {
  const rename = useRenameDevice();
  const [name, setName] = useState(device.name);
  const save = () => {
    const next = name.trim();
    if (next && next !== device.name) rename.mutate({ id: device.id, name: next });
    onDone();
  };
  return (
    <Input
      size="sm"
      autoFocus
      autoComplete="off"
      className="max-w-72"
      aria-label={`New name for ${device.name}`}
      maxLength={80}
      value={name}
      onFocus={(e) => e.currentTarget.select()}
      onChange={(e) => setName(e.target.value)}
      onBlur={save}
      onKeyDown={(e) => {
        if (e.key === "Enter") save();
        if (e.key === "Escape") {
          // Else it closes Settings too.
          e.stopPropagation();
          onDone();
        }
      }}
    />
  );
}

function RevokeCallout({
  device,
  current,
  onDone,
}: {
  device: ListedDevice;
  current: string | null;
  onDone: () => void;
}) {
  const revoke = useRevokeDevice();
  const openMachine = useOpenMachine();
  const question = revokeQuestion(device, current);
  const { machine } = device;
  return (
    <Callout tone="error">
      <p>
        <strong className="font-semibold">{question.title}</strong> {question.text}
      </p>
      <div className="flex flex-wrap gap-2">
        {device.id === current ? (
          // As the sidebar's Sign out: it clears the cookie too, and answers with a page that says so.
          <form method="post" action={SIGN_OUT_PATH}>
            <Button type="submit" size="xs" variant="destructive">
              {question.confirm}
            </Button>
          </form>
        ) : (
          <Button
            size="xs"
            variant="destructive"
            disabled={revoke.isPending}
            onClick={() => revoke.mutate(device.id, { onSuccess: onDone })}
          >
            {question.confirm}
          </Button>
        )}
        {question.inFleet && machine ? (
          <Button size="xs" variant="outline" onClick={() => openMachine(machine.id)}>
            Open in Fleet
          </Button>
        ) : null}
        <Button size="xs" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
      </div>
    </Callout>
  );
}

function DeviceRow({ device, current, now }: { device: ListedDevice; current: string | null; now: Date }) {
  const [doing, setDoing] = useState<"rename" | "revoke" | null>(null);
  const openMachine = useOpenMachine();
  const view = deviceView(device, current, now);
  const { machine } = device;
  const done = () => setDoing(null);
  return (
    <li className="flex flex-col gap-2 py-1.5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <div className="min-w-0 flex-1 basis-36">
          {doing === "rename" ? (
            <RenameField device={device} onDone={done} />
          ) : (
            <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              {view.online === null ? null : (
                <StatusDot tone={view.online ? "success" : "muted"} label={view.online ? "Online" : "Offline"} />
              )}
              <span className="flex min-w-0 items-center gap-2">
                <span className="min-w-0 text-sm font-medium break-words">{view.name}</span>
                {/* A machine is called what its card in the Fleet says. */}
                {device.kind === "runner" ? null : (
                  <Button
                    size="icon-micro"
                    variant="ghost-muted"
                    aria-label={`Rename ${view.name}`}
                    onClick={() => setDoing("rename")}
                  >
                    <PencilIcon className="size-3" />
                  </Button>
                )}
              </span>
              {view.badge ? <ToneBadge tone={view.badge.tone}>{view.badge.label}</ToneBadge> : null}
            </span>
          )}
          <p className="text-xs text-muted-foreground tabular-nums">{view.facts.join(" · ")}</p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {machine ? (
            <Button size="xs" variant="ghost" onClick={() => openMachine(machine.id)}>
              Open in Fleet
            </Button>
          ) : null}
          <Button
            size="xs"
            variant="outline"
            aria-label={`Revoke ${view.name}`}
            aria-expanded={doing === "revoke"}
            onClick={() => setDoing(doing === "revoke" ? null : "revoke")}
          >
            Revoke…
          </Button>
        </div>
      </div>
      {doing === "revoke" ? <RevokeCallout device={device} current={current} onDone={done} /> : null}
    </li>
  );
}

function DeviceRows({ devices, empty, ...row }: { devices: ListedDevice[]; empty: string } & RowProps) {
  if (devices.length === 0) return <p className="text-xs text-muted-foreground">{empty}</p>;
  return (
    <ul className="flex flex-col">
      {devices.map((device) => (
        <DeviceRow key={device.id} device={device} {...row} />
      ))}
    </ul>
  );
}

interface RowProps {
  current: string | null;
  now: Date;
}

function BrowsersPart({ devices, ...row }: { devices: ListedDevice[] } & RowProps) {
  const signOut = useSignOutOthers();
  const [asking, setAsking] = useState(false);
  const others = devices.filter((d) => d.id !== row.current).length;
  return (
    <Part
      title="Browsers and apps"
      action={
        others > 0 ? (
          <Button
            id="integrations.devices.sign-out-others"
            size="xs"
            variant="ghost"
            aria-expanded={asking}
            onClick={() => setAsking(!asking)}
          >
            Sign out all other browsers…
          </Button>
        ) : null
      }
    >
      {asking && others > 0 ? (
        <Callout tone="error">
          <p>
            <strong className="font-semibold">
              {others === 1 ? "Sign out the other browser?" : `Sign out the ${others} other browsers?`}
            </strong>{" "}
            {others === 1 ? "It has" : "They have"} to sign in again to use this board. This browser, your agents and
            your machines stay connected.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              size="xs"
              variant="destructive"
              disabled={signOut.isPending}
              onClick={() => signOut.mutate(undefined, { onSuccess: () => setAsking(false) })}
            >
              Sign out
            </Button>
            <Button size="xs" variant="ghost" onClick={() => setAsking(false)}>
              Cancel
            </Button>
          </div>
        </Callout>
      ) : null}
      <DeviceRows devices={devices} empty="No browser is signed in." {...row} />
    </Part>
  );
}

function DeviceListCard({ list, signIn }: { list: DeviceList; signIn: SignInKind | null }) {
  // Every second for a countdown; otherwise so "5m ago" doesn't stand still.
  const now = useNow(list.devices.some(isWaiting) ? 1_000 : 30_000);
  const { browsers, agents, machines } = deviceGroups(list);
  const row = { current: list.current, now };
  return (
    <SettingsGroup>
      {signIn ? <SignInPart kind={signIn} /> : null}
      {signIn === "passkey" ? <PasskeysPart /> : null}
      <BrowsersPart devices={browsers} {...row} />
      <Part title="Agents">
        <DeviceRows
          devices={agents}
          empty="No agents yet. Add one to let Claude Code, Codex or another app use this board."
          {...row}
        />
      </Part>
      <Part title="Machines">
        <DeviceRows
          devices={machines}
          empty="No machine has a credential. Add the computer your agents work on to start tasks from here."
          {...row}
        />
      </Part>
      <SettingsNote>
        After restoring this server from a backup, look through this list: devices you revoked since that backup work
        again.
      </SettingsNote>
    </SettingsGroup>
  );
}

function AddMenu({ onAgent, onMachine }: { onAgent: () => void; onMachine: (() => void) | null }) {
  const item = (icon: ReactNode, title: string, text: string, onClick: (() => void) | null) => (
    <MenuItem disabled={!onClick} onClick={() => onClick?.()} className="items-start">
      {icon}
      <span className="flex min-w-0 flex-col">
        <span>{title}</span>
        <span className="text-xs text-muted-foreground">{text}</span>
      </span>
    </MenuItem>
  );
  return (
    <Menu>
      <MenuTrigger id="integrations.devices.add" render={<Button size="xs" variant="outline" />}>
        <PlusIcon /> Add <ChevronDownIcon />
      </MenuTrigger>
      <MenuPopup align="end" className="w-72">
        {item(<BotIcon />, "Agent…", "An app like Claude Code or Codex, which works on this board's tasks.", onAgent)}
        {item(<ServerIcon />, "Machine…", "A computer that runs tasks you start from this board.", onMachine)}
      </MenuPopup>
    </Menu>
  );
}

/**
 * Settings › Integrations › Devices, on a board in the cloud: everything that holds a credential for it
 * (docs/features/cortex.md#the-devices-page).
 */
export function DevicesSection() {
  const devices = useDevices();
  const session = useSessionInfo();
  const fleet = useFleet();
  const join = useJoinCode();
  const [adding, setAdding] = useState<"agent" | "machine" | "by-hand" | null>(null);
  const close = () => setAdding(null);
  const closeMachine = (next: "by-hand" | null) => {
    setAdding(next);
    join.close();
  };
  const addMachine = () => {
    setAdding("machine");
    join.make();
  };
  return (
    <section id="integrations.devices.list" className="scroll-mt-4 space-y-2.5">
      <SettingsSectionHeader
        title="Devices"
        headerAction={
          devices.data ? (
            <AddMenu onAgent={() => setAdding("agent")} onMachine={fleet.data ? addMachine : null} />
          ) : null
        }
      />
      {devices.data ? (
        <DeviceListCard list={devices.data} signIn={session.data?.signIn ?? null} />
      ) : (
        <SettingsGroup>
          {devices.error ? (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-3 sm:px-4">
              <p role="alert" className="min-w-0 flex-1 text-xs text-muted-foreground">
                Couldn&apos;t load the devices. {devices.error.message}
              </p>
              <Button size="xs" variant="outline" disabled={devices.isFetching} onClick={() => void devices.refetch()}>
                {devices.isFetching ? "Trying…" : "Try again"}
              </Button>
            </div>
          ) : (
            <SettingsNote>Loading devices...</SettingsNote>
          )}
        </SettingsGroup>
      )}
      {adding === "agent" ? <AddCredentialDialog kind="client" onClose={close} /> : null}
      {adding === "by-hand" ? <AddCredentialDialog kind="runner" onClose={close} /> : null}
      {adding === "machine" && fleet.data ? (
        <AddMachineDialog
          data={fleet.data}
          inCloud
          join={join}
          onByHand={() => closeMachine("by-hand")}
          onClose={() => closeMachine(null)}
        />
      ) : null}
    </section>
  );
}

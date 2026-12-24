import { SIGN_OUT_PATH, type DeviceList, type ListedDevice, type SignInKind } from "@repo/contracts";
import { PencilIcon, PlusIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { useNow } from "~/hooks/useNow";
import { useDevices, useRenameDevice, useRevokeDevice, useSignOutOthers } from "~/state/devices";
import { useSessionInfo } from "~/state/queries";
import { Callout, ToneBadge } from "../fleet/parts";
import {
  SettingsGroup,
  SettingsNote,
  SettingsRow,
  SettingsSection,
  SettingsSectionHeader,
} from "../shell/settingsLayout";
import { AddCredentialDialog } from "./AddCredentialDialog";
import { deviceGroups, deviceView, isWaiting, revokeQuestion } from "./devices.logic";
import { PasskeysPart, SignInPart } from "./SignInPart";

// Settings › Sign-in & devices: what holds a credential for the server, but its machines, which the Fleet lists.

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
  const question = revokeQuestion(device, current);
  return (
    <Callout tone="error">
      <p>
        <strong className="font-semibold">{question.title}</strong> {question.text}
      </p>
      <div className="flex flex-wrap gap-2">
        {device.id === current ? (
          // As the sidebar's Sign out: it clears the cookie too, and answers with a page that says so.
          <form method="post" action={SIGN_OUT_PATH}>
            <Button type="submit" size="sm" variant="destructive">
              {question.confirm}
            </Button>
          </form>
        ) : (
          <Button
            size="sm"
            variant="destructive"
            disabled={revoke.isPending}
            onClick={() => revoke.mutate(device.id, { onSuccess: onDone })}
          >
            {question.confirm}
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
      </div>
    </Callout>
  );
}

function DeviceRow({ device, current, now }: { device: ListedDevice; current: string | null; now: Date }) {
  const [doing, setDoing] = useState<"rename" | "revoke" | null>(null);
  const view = deviceView(device, current, now);
  const done = () => setDoing(null);
  return (
    <li className="flex flex-col gap-2 py-1.5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <div className="min-w-0 flex-1 basis-36">
          {doing === "rename" ? (
            <RenameField device={device} onDone={done} />
          ) : (
            <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              <span className="flex min-w-0 items-center gap-2">
                <span className="min-w-0 truncate text-sm font-medium" title={view.name}>
                  {view.name}
                </span>
                <Button
                  size="icon-micro"
                  variant="ghost-muted"
                  className="pointer-coarse:size-10"
                  aria-label={`Rename ${view.name}`}
                  onClick={() => setDoing("rename")}
                >
                  <PencilIcon className="size-3" />
                </Button>
              </span>
              {view.badge ? <ToneBadge tone={view.badge.tone}>{view.badge.label}</ToneBadge> : null}
            </span>
          )}
          <p className="text-xs text-muted-foreground tabular-nums">{view.facts.join(" · ")}</p>
        </div>
        <Button
          size="sm"
          variant="outline"
          aria-label={`Revoke ${view.name}`}
          aria-expanded={doing === "revoke"}
          onClick={() => setDoing(doing === "revoke" ? null : "revoke")}
        >
          Revoke…
        </Button>
      </div>
      {doing === "revoke" ? <RevokeCallout device={device} current={current} onDone={done} /> : null}
    </li>
  );
}

function DeviceRows({ devices, empty, ...row }: { devices: ListedDevice[]; empty: string } & RowProps) {
  if (devices.length === 0) return <SettingsNote>{empty}</SettingsNote>;
  return (
    <ul className="flex flex-col px-3 py-1.5 sm:px-4">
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
    <section className="space-y-2.5">
      <SettingsSectionHeader
        title="Browsers and apps"
        headerAction={
          others > 0 ? (
            <Button
              id="server.devices.sign-out-others"
              size="xs"
              variant="outline"
              aria-expanded={asking}
              onClick={() => setAsking(!asking)}
            >
              Sign out others…
            </Button>
          ) : null
        }
      />
      <SettingsGroup>
        {asking && others > 0 ? (
          <div className="px-3 py-3 sm:px-4">
            <Callout tone="error">
              <p>
                <strong className="font-semibold">
                  {others === 1 ? "Sign out the other browser?" : `Sign out the ${others} other browsers?`}
                </strong>{" "}
                Agents and machines stay connected.
              </p>
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  variant="destructive"
                  disabled={signOut.isPending}
                  onClick={() => signOut.mutate(undefined, { onSuccess: () => setAsking(false) })}
                >
                  Sign out
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setAsking(false)}>
                  Cancel
                </Button>
              </div>
            </Callout>
          </div>
        ) : null}
        <DeviceRows devices={devices} empty="No browser is signed in." {...row} />
      </SettingsGroup>
    </section>
  );
}

function DeviceLists({ list, onAddAgent }: { list: DeviceList; onAddAgent: () => void }) {
  // Every second for a countdown; otherwise so "5m ago" doesn't stand still.
  const now = useNow(list.devices.some(isWaiting) ? 1_000 : 30_000);
  const { browsers, agents, machines } = deviceGroups(list);
  const row = { current: list.current, now };
  return (
    <>
      <BrowsersPart devices={browsers} {...row} />
      <SettingsSection
        title="Agents"
        headerAction={
          <Button id="server.devices.add" size="xs" variant="outline" onClick={onAddAgent}>
            <PlusIcon /> Add agent
          </Button>
        }
      >
        <DeviceRows devices={agents} empty="No agents yet." {...row} />
      </SettingsSection>
      {/* Made by hand for a script, from the Fleet's Add machine; a machine that joined is listed there. */}
      {machines.length > 0 ? (
        <SettingsSection title="Machine credentials not used yet">
          <DeviceRows devices={machines} empty="" {...row} />
        </SettingsSection>
      ) : null}
    </>
  );
}

/** How the owner signs in: unknown is not "none", so a failed read says so rather than hide the section. */
function SignInSection({ session }: { session: ReturnType<typeof useSessionInfo> }) {
  const signIn: SignInKind | null | undefined = session.data ? session.data.signIn : undefined;
  if (signIn === null) return null;
  return (
    <section className="space-y-2.5">
      <SettingsSectionHeader title="Sign-in" />
      <SettingsGroup>
        {signIn ? (
          <SignInPart kind={signIn} />
        ) : session.error ? (
          <SettingsRow
            title="Couldn't read how you sign in"
            description={session.error.message}
            control={
              <Button size="sm" variant="outline" disabled={session.isFetching} onClick={() => void session.refetch()}>
                Try again
              </Button>
            }
          />
        ) : (
          <SettingsNote>Loading...</SettingsNote>
        )}
      </SettingsGroup>
      {signIn === "passkey" ? <PasskeysPart /> : null}
    </section>
  );
}

/** Settings › Sign-in & devices (docs/features/cortex.md#the-devices-page). */
export function DevicesSection() {
  const devices = useDevices();
  const session = useSessionInfo();
  const [adding, setAdding] = useState(false);
  return (
    <section id="server.devices.list" className="scroll-mt-4 space-y-6">
      <SignInSection session={session} />
      {devices.data ? (
        <DeviceLists list={devices.data} onAddAgent={() => setAdding(true)} />
      ) : (
        <SettingsSection title="Devices">
          {devices.error ? (
            <SettingsRow
              title="Couldn't load the devices"
              description={devices.error.message}
              control={
                <Button
                  size="sm"
                  variant="outline"
                  disabled={devices.isFetching}
                  onClick={() => void devices.refetch()}
                >
                  Try again
                </Button>
              }
            />
          ) : (
            <SettingsNote>Loading devices...</SettingsNote>
          )}
        </SettingsSection>
      )}
      {adding ? <AddCredentialDialog kind="client" onClose={() => setAdding(false)} /> : null}
    </section>
  );
}

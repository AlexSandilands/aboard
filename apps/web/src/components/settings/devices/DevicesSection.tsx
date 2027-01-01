import { BRAND, SIGN_OUT_PATH, type DeviceList, type ListedDevice } from "@repo/contracts";
import {
  BotIcon,
  GlobeIcon,
  KeyRoundIcon,
  MonitorIcon,
  PlusIcon,
  SmartphoneIcon,
  TerminalIcon,
  type LucideIcon,
} from "lucide-react";
import { useRef, useState } from "react";
import { ConfirmDialog } from "~/components/task/ConfirmDialog";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { MenuCheckboxItem, MenuItem, MenuSeparator } from "~/components/ui/menu";
import { useNow } from "~/hooks/useNow";
import { signedOut } from "~/hooks/useSigningOut";
import { useDevices, useRenameDevice, useRevokeDevice, useSetCanManage, useSignOutOthers } from "~/state/devices";
import { useSessionInfo } from "~/state/queries";
import { ListRow, ListRows, ListTile } from "../shell/listRows";
import { SettingsNote, SettingsRow, SettingsSection } from "../shell/settingsLayout";
import { AddCredentialDialog } from "./AddCredentialDialog";
import {
  deviceGroups,
  deviceIcon,
  deviceView,
  revokeQuestion,
  shortList,
  signedInCounts,
  signOutOthersQuestion,
  type DeviceIcon,
  type Question,
} from "./devices.logic";
import { isWaiting } from "./waitingDevice";
import { ManageAskRow } from "./ManageAskRow";
import { RenameDialog } from "./RenameDialog";
import { PasskeysPart, SignInPart } from "./SignInPart";
import type { SettingId } from "~/components/settings/shell/settingsIndex.logic";

// Settings › Sign-in & devices: how the owner signs in, where they are signed in, and what they let in besides. The
// machines are on the Cortex page.

/** The page's two windows, which outlive the row that opened them: a list read again can take the row away. */
export interface DeviceWindows {
  rename: (what: { name: string; save: (name: string) => void }) => void;
  ask: (question: Question, run: () => void | Promise<unknown>) => void;
}

const ICONS: Record<DeviceIcon, LucideIcon> = {
  app: MonitorIcon,
  phone: SmartphoneIcon,
  browser: GlobeIcon,
  connected: BotIcon,
  key: TerminalIcon,
};

interface RowProps {
  current: string | null;
  othersManage: boolean;
  now: Date;
  windows: DeviceWindows;
}

function DeviceRow({ device, current, now, windows, othersManage }: { device: ListedDevice } & RowProps) {
  const rename = useRenameDevice();
  const revoke = useRevokeDevice();
  const manage = useSetCanManage();
  const signOut = useRef<HTMLFormElement>(null);
  const view = deviceView(device, current, now);
  const here = device.id === current;
  const question = revokeQuestion(device, current, othersManage);
  return (
    <ListRow
      icon={<ListTile icon={ICONS[deviceIcon(device)]} />}
      title={device.name}
      tag={
        view.tag ? (
          <Badge variant={view.tag.tone} size="sm">
            {view.tag.label}
          </Badge>
        ) : null
      }
      line={view.line}
      // As the sidebar's Sign out: a form, which clears the cookie too and answers with a page that says so.
      action={here ? <form ref={signOut} method="post" action={SIGN_OUT_PATH} hidden /> : null}
      menu={
        <>
          <MenuItem
            onClick={() =>
              windows.rename({ name: device.name, save: (name) => rename.mutate({ id: device.id, name }) })
            }
          >
            Rename…
          </MenuItem>
          {device.kind === "browser" ? (
            <>
              <MenuCheckboxItem
                variant="switch"
                checked={device.canManage}
                // Not from here: this page would close on the one who switched it.
                disabled={here}
                closeOnClick={false}
                onCheckedChange={(canManage) => manage.mutate({ id: device.id, canManage })}
              >
                Can manage Cortex
              </MenuCheckboxItem>
              <MenuSeparator />
            </>
          ) : null}
          <MenuItem
            variant="destructive"
            onClick={() =>
              windows.ask(question, () => {
                if (!here) return revoke.mutateAsync(device.id);
                signOut.current?.requestSubmit();
                return signedOut();
              })
            }
          >
            {question.confirm}…
          </MenuItem>
        </>
      }
    />
  );
}

/** Where the owner is signed in, with the devices that ask to manage Cortex at the top. */
function SignedInPart({ browsers, asking, ...row }: { browsers: ListedDevice[]; asking: ListedDevice[] } & RowProps) {
  const signOut = useSignOutOthers();
  const [all, setAll] = useState(false);
  const { shown, more } = shortList(browsers, all);
  const { others } = signedInCounts({ browsers, asking }, row.current);
  return (
    <SettingsSection
      id="server.devices.list"
      title="Where you're signed in"
      headerAction={
        others > 0 ? (
          <Button
            id={"server.devices.sign-out-others" satisfies SettingId}
            size="xs"
            variant="outline"
            onClick={() => row.windows.ask(signOutOthersQuestion(others), () => signOut.mutateAsync())}
          >
            Sign out everywhere else…
          </Button>
        ) : null
      }
    >
      {asking.map((device) => (
        <ManageAskRow
          key={device.id}
          ask={{ id: device.id, name: device.name, signedInAt: device.createdAt }}
          icon={<ListTile icon={ICONS[deviceIcon(device)]} />}
          className="first:rounded-t-xl sm:px-4"
        />
      ))}
      <ListRows label="Where you're signed in">
        {shown.map((device) => (
          <DeviceRow key={device.id} device={device} {...row} />
        ))}
        {more > 0 ? (
          <li>
            <button
              type="button"
              aria-expanded={all}
              onClick={() => setAll(!all)}
              className="w-full cursor-pointer px-3 py-2.5 text-start text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring sm:px-4"
            >
              {all ? "Show fewer" : `Show ${more} more`}
            </button>
          </li>
        ) : null}
      </ListRows>
      <SettingsNote>
        The browsers and desktop apps you use Cortex in. A new one can&apos;t manage Cortex until you allow it.
      </SettingsNote>
    </SettingsSection>
  );
}

function AppsPart({ apps, onAdd, ...row }: { apps: ListedDevice[]; onAdd: () => void } & RowProps) {
  return (
    <SettingsSection
      title="Connected apps"
      headerAction={
        <Button id={"server.devices.add" satisfies SettingId} size="xs" variant="outline" onClick={onAdd}>
          <PlusIcon /> Add…
        </Button>
      }
    >
      {apps.length > 0 ? (
        <>
          <ListRows label="Connected apps">
            {apps.map((device) => (
              <DeviceRow key={device.id} device={device} {...row} />
            ))}
          </ListRows>
          <SettingsNote>
            Assistants and scripts that use your boards for you. They can never manage Cortex.
          </SettingsNote>
        </>
      ) : (
        <SettingsRow
          title={
            <span className="flex items-center gap-2 font-normal text-muted-foreground">
              <KeyRoundIcon aria-hidden className="size-4" />
              No apps connected
            </span>
          }
          description="An app like Claude connects by signing in. A script gets a key from Add."
        />
      )}
    </SettingsSection>
  );
}

function DeviceLists({ list, onAdd, windows }: { list: DeviceList; onAdd: () => void; windows: DeviceWindows }) {
  // Every second for a countdown; otherwise so "5m ago" doesn't stand still.
  const now = useNow(list.devices.some(isWaiting) ? 1_000 : 30_000);
  const { browsers, asking, apps, commandLines, machines } = deviceGroups(list);
  const row = { current: list.current, othersManage: list.othersManage, now, windows };
  return (
    <>
      {/* Nobody signs in with `local`, so there is nowhere to list. */}
      {signedInCounts({ browsers, asking }, list.current).all > 0 ? (
        <SignedInPart browsers={browsers} asking={asking} {...row} />
      ) : null}
      <AppsPart apps={apps} onAdd={onAdd} {...row} />
      {commandLines.length > 0 ? (
        <SettingsSection title="Command lines">
          <ListRows label="Command lines">
            {commandLines.map((device) => (
              <DeviceRow key={device.id} device={device} {...row} />
            ))}
          </ListRows>
          <SettingsNote>
            Computers where you ran <code className="font-mono">{BRAND.id} login</code>. What can&apos;t be taken back
            still waits for your yes on the board.
          </SettingsNote>
        </SettingsSection>
      ) : null}
      {/* Made by hand for a script, from Add machine; a machine that joined is on the Cortex page. */}
      {machines.length > 0 ? (
        <SettingsSection title="Machine credentials not used yet">
          <ListRows label="Machine credentials not used yet">
            {machines.map((device) => (
              <DeviceRow key={device.id} device={device} {...row} />
            ))}
          </ListRows>
        </SettingsSection>
      ) : null}
    </>
  );
}

/** How the owner signs in. The page waits for the session, which says so. */
function HowPart({ list, windows }: { list: DeviceList | undefined; windows: DeviceWindows }) {
  const signIn = useSessionInfo().data?.signIn;
  if (!signIn) return null;
  return signIn === "passkey" ? <PasskeysPart windows={windows} /> : <SignInPart kind={signIn} account={list} />;
}

/** Settings › Sign-in & devices (docs/features/cortex.md#the-devices-page). */
export function DevicesSection() {
  const devices = useDevices();
  const [adding, setAdding] = useState(false);
  const [asking, setAsking] = useState<{ question: Question; run: () => void; open: boolean } | null>(null);
  const [renaming, setRenaming] = useState<Parameters<DeviceWindows["rename"]>[0] | null>(null);
  const [windows] = useState<DeviceWindows>(() => ({
    rename: setRenaming,
    ask: (question, run) => setAsking({ question, run, open: true }),
  }));
  return (
    <div className="space-y-6">
      <HowPart list={devices.data} windows={windows} />
      {devices.data ? (
        <DeviceLists list={devices.data} onAdd={() => setAdding(true)} windows={windows} />
      ) : (
        <SettingsSection id="server.devices.list" title="Where you're signed in">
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
      {asking ? (
        <ConfirmDialog
          // Kept as it closes, so its words don't go before it does.
          open={asking.open}
          onOpenChange={(open) => setAsking((was) => was && { ...was, open })}
          title={asking.question.title}
          description={asking.question.text}
          confirmLabel={asking.question.confirm}
          onConfirm={asking.run}
        />
      ) : null}
      {renaming ? <RenameDialog name={renaming.name} onSave={renaming.save} onClose={() => setRenaming(null)} /> : null}
    </div>
  );
}

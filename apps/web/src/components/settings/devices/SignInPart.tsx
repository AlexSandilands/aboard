import { PASSKEY_NEW_PATH, type DeviceList, type Passkey, type SignInKind } from "@repo/contracts";
import { FingerprintIcon, PlusIcon } from "lucide-react";
import { Button } from "~/components/ui/button";
import { MenuItem } from "~/components/ui/menu";
import { usePasskeys, useRenamePasskey, useRevokePasskey } from "~/state/passkeys";
import { ListRow, ListRows, ListTile } from "../shell/listRows";
import { SettingsNote, SettingsRow, SettingsSection } from "../shell/settingsLayout";
import { passkeyLine, removePasskeyQuestion, signInView } from "./devices.logic";
import type { DeviceWindows } from "./DevicesSection";

/**
 * How the owner signs in to this server where it isn't with passkeys: the server's environment, not a setting
 * (docs/features/cortex.md#sign-in-and-devices).
 */
export function SignInPart({
  kind,
  account,
}: {
  kind: Exclude<SignInKind, "passkey">;
  account: Pick<DeviceList, "signInAs" | "signInAt"> | undefined;
}) {
  const view = signInView(kind, account);
  return (
    <SettingsSection id="server.devices.sign-in" title="Sign-in">
      <SettingsRow
        title={view.title}
        description={view.text}
        infoLabel="How to change it"
        info="Set where Cortex is hosted. The hosting guide says how to change it."
      />
    </SettingsSection>
  );
}

/** The passkey page, which comes back here once the new passkey is added. */
const addPasskeyHref = (): string => {
  const { pathname, search, hash } = window.location;
  return `${PASSKEY_NEW_PATH}?${new URLSearchParams({ returnTo: pathname + search + hash }).toString()}`;
};

function PasskeyRow({ passkey, only, windows }: { passkey: Passkey; only: boolean; windows: DeviceWindows }) {
  const rename = useRenamePasskey();
  const revoke = useRevokePasskey();
  return (
    <ListRow
      icon={<ListTile icon={FingerprintIcon} />}
      title={passkey.name}
      line={passkeyLine(passkey)}
      menu={
        <>
          <MenuItem
            onClick={() =>
              windows.rename({ name: passkey.name, save: (name) => rename.mutate({ id: passkey.id, name }) })
            }
          >
            Rename…
          </MenuItem>
          <MenuItem
            variant="destructive"
            // Without one nobody could sign in, until a setup link is made on the server's computer.
            disabled={only || revoke.isPending}
            onClick={() => windows.ask(removePasskeyQuestion(passkey.name), () => revoke.mutate(passkey.id))}
          >
            {only ? "Remove (add another first)" : "Remove…"}
          </MenuItem>
        </>
      }
    />
  );
}

/** The owner's passkeys, on a server that signs in with them. */
export function PasskeysPart({ windows }: { windows: DeviceWindows }) {
  const passkeys = usePasskeys(true);
  const list = passkeys.data?.passkeys;
  return (
    <SettingsSection
      id="server.devices.sign-in"
      title="Your passkeys"
      headerAction={
        // A link has no disabled state: offline it leads to a page that says so.
        <Button size="xs" variant="outline" render={<a href={addPasskeyHref()} aria-label="Add passkey" />}>
          <PlusIcon /> Add passkey
        </Button>
      }
    >
      {passkeys.error && !list ? (
        <SettingsNote>Couldn&apos;t load the passkeys. {passkeys.error.message}</SettingsNote>
      ) : !list ? (
        <SettingsNote>Loading passkeys...</SettingsNote>
      ) : list.length === 0 ? (
        <SettingsNote>No passkey yet.</SettingsNote>
      ) : (
        <ListRows label="Your passkeys">
          {list.map((passkey) => (
            <PasskeyRow key={passkey.id} passkey={passkey} only={list.length === 1} windows={windows} />
          ))}
        </ListRows>
      )}
      <SettingsNote>What you sign in to Cortex with: a computer, a phone or a security key.</SettingsNote>
    </SettingsSection>
  );
}

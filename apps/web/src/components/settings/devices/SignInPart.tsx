import { PASSKEY_NEW_PATH, brandEnv, type Passkey, type SignInKind } from "@repo/contracts";
import { PencilIcon, PlusIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { usePasskeys, useRenamePasskey, useRevokePasskey } from "~/state/passkeys";
import { Callout } from "../fleet/parts";
import { SettingsNote, SettingsSection, SettingsRow } from "../settingsLayout";
import { passkeyFacts, signInView } from "./devices.logic";

/**
 * How the owner signs in to this server, and how to change it: the server's environment, not a setting
 * (docs/features/cortex.md#sign-in-and-devices).
 */
export function SignInPart({ kind }: { kind: SignInKind }) {
  const view = signInView(kind);
  return (
    <SettingsRow
      id="server.devices.sign-in"
      title={`Sign-in: ${view.title}`}
      description={view.text}
      infoLabel="How to change it"
      info={
        <>
          Set <code className="font-mono">{brandEnv("SIGN_IN")}</code> where the server starts (local, passkey,
          tailscale, oidc or workos) and start it again. The hosting guide says what each needs.
        </>
      }
    />
  );
}

/** The passkey page, which comes back here once the new passkey is added. */
const addPasskeyHref = (): string => {
  const { pathname, search, hash } = window.location;
  return `${PASSKEY_NEW_PATH}?${new URLSearchParams({ returnTo: pathname + search + hash }).toString()}`;
};

function RenamePasskey({ passkey, onDone }: { passkey: Passkey; onDone: () => void }) {
  const rename = useRenamePasskey();
  const [name, setName] = useState(passkey.name);
  const save = () => {
    const next = name.trim();
    if (next && next !== passkey.name) rename.mutate({ id: passkey.id, name: next });
    onDone();
  };
  return (
    <Input
      size="sm"
      autoFocus
      autoComplete="off"
      className="max-w-72"
      aria-label={`New name for ${passkey.name}`}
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

function PasskeyRow({ passkey, last }: { passkey: Passkey; last: boolean }) {
  const [doing, setDoing] = useState<"rename" | "revoke" | null>(null);
  const revoke = useRevokePasskey();
  const done = () => setDoing(null);
  return (
    <li className="flex flex-col gap-2 py-1.5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <div className="min-w-0 flex-1 basis-36">
          {doing === "rename" ? (
            <RenamePasskey passkey={passkey} onDone={done} />
          ) : (
            <span className="flex min-w-0 items-center gap-2">
              <span className="min-w-0 text-sm font-medium break-words">{passkey.name}</span>
              <Button
                size="icon-micro"
                variant="ghost-muted"
                aria-label={`Rename ${passkey.name}`}
                onClick={() => setDoing("rename")}
              >
                <PencilIcon className="size-3" />
              </Button>
            </span>
          )}
          <p className="text-xs text-muted-foreground tabular-nums">{passkeyFacts(passkey).join(" · ")}</p>
        </div>
        <Button
          size="sm"
          variant="outline"
          aria-label={`Revoke ${passkey.name}`}
          aria-expanded={doing === "revoke"}
          onClick={() => setDoing(doing === "revoke" ? null : "revoke")}
        >
          Revoke…
        </Button>
      </div>
      {doing === "revoke" ? (
        <Callout tone="error">
          {last ? (
            <p>
              <strong className="font-semibold">This is the only passkey.</strong> Add another first: without one,
              nobody can sign in until a setup link is made on the server&apos;s computer.
            </p>
          ) : (
            <p>
              <strong className="font-semibold">Revoke “{passkey.name}”?</strong> Browsers signed in with it stay signed
              in.
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            {last ? null : (
              <Button
                size="sm"
                variant="destructive"
                disabled={revoke.isPending}
                onClick={() => revoke.mutate(passkey.id, { onSuccess: done })}
              >
                Revoke
              </Button>
            )}
            <Button size="sm" variant="ghost" onClick={done}>
              Cancel
            </Button>
          </div>
        </Callout>
      ) : null}
    </li>
  );
}

/** The owner's passkeys, on a server that signs in with them. */
export function PasskeysPart() {
  const passkeys = usePasskeys(true);
  const list = passkeys.data?.passkeys;
  return (
    <SettingsSection
      title="Passkeys"
      headerAction={
        <Button size="xs" variant="outline" render={<a href={addPasskeyHref()} aria-label="Add a passkey" />}>
          <PlusIcon /> Add
        </Button>
      }
    >
      {passkeys.error ? (
        <SettingsNote>Couldn&apos;t load the passkeys. {passkeys.error.message}</SettingsNote>
      ) : !list ? (
        <SettingsNote>Loading passkeys...</SettingsNote>
      ) : list.length === 0 ? (
        <SettingsNote>No passkey yet.</SettingsNote>
      ) : (
        <ul className="flex flex-col px-3 py-1.5 sm:px-4">
          {list.map((passkey) => (
            <PasskeyRow key={passkey.id} passkey={passkey} last={list.length === 1} />
          ))}
        </ul>
      )}
    </SettingsSection>
  );
}

import { useState, type FormEvent } from "react";
import { LogInIcon, LogOutIcon } from "lucide-react";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import {
  Select,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Spinner } from "~/components/ui/spinner";
import { SettingsRow } from "~/components/settings/settingsLayout";
import { choiceOf, cortexHost, groupProblem, pickerGroups, shownValue } from "./desktopBoards.logic";
import type { DesktopBoardsControl } from "./useDesktopBoards";

/**
 * Settings › Desktop app's board rows: which board the app shows, of this computer's and Cortex's, and the Cortex it
 * shows boards of (docs/features/desktop.md#boards-on-a-cortex). The tray has the same list.
 */
export function DesktopBoardRows({ control }: { control: DesktopBoardsControl }) {
  const { boards } = control;
  const groups = pickerGroups(boards);
  const items = groups.flatMap((group) => group.options);
  const problems = boards.groups
    .map((group) => groupProblem(group))
    .filter((problem): problem is string => problem !== null);
  return (
    <>
      <SettingsRow
        id="board.desktop.board"
        title="Board on screen"
        description="The app shows one board at a time, from this computer or from Cortex. This computer's server keeps running either way, and the tray has the same list."
        status={problems.length ? <span>{problems.join(" ")}</span> : null}
        control={
          <Select
            items={items}
            value={shownValue(boards)}
            onValueChange={(value) => {
              const choice = value ? choiceOf(value) : null;
              if (choice) control.show(choice);
            }}
          >
            <SelectTrigger size="sm" className="w-full sm:w-56" aria-label="Board on screen">
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              {groups.map((group) => (
                <SelectGroup key={group.server}>
                  <SelectGroupLabel>{group.label}</SelectGroupLabel>
                  {group.options.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectGroup>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      <CortexRow control={control} />
    </>
  );
}

function CortexRow({ control }: { control: DesktopBoardsControl }) {
  const { boards } = control;
  const { cortexUrl, canChangeCortex, signIn } = boards;
  const [editing, setEditing] = useState(false);
  const cortex = boards.groups.find(({ server }) => server === "cortex");

  if (!cortexUrl || editing) {
    return (
      <SettingsRow
        id="board.desktop.cortex"
        title="Cortex"
        description={
          canChangeCortex
            ? "The address of your Cortex, your board in the cloud. The app checks that it is one, then lists its boards beside this computer's, and you sign in through your browser."
            : "Set the Cortex address from one of this computer's boards."
        }
      >
        {canChangeCortex ? (
          <CortexAddressForm
            initial={cortexUrl ?? ""}
            onSave={async (address) => {
              const result = await control.setCortexAddress(address);
              if (result.ok) setEditing(false);
              return result.ok ? null : result.error;
            }}
            onCancel={cortexUrl ? () => setEditing(false) : null}
          />
        ) : null}
      </SettingsRow>
    );
  }

  const signedOut = cortex?.status === "signed-out";
  const waiting = signIn.status === "waiting";
  return (
    <SettingsRow
      id="board.desktop.cortex"
      title={
        <>
          Cortex{" "}
          <span className="ms-1 font-mono text-xs font-normal text-muted-foreground">{cortexHost(cortexUrl)}</span>
        </>
      }
      description="The app signs in to Cortex through your browser, where your passkey works, with a session of its own you can revoke under Devices there."
      status={
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          {waiting ? (
            <>
              <Spinner aria-hidden className="size-3.5" />
              <span>Waiting for your browser…</span>
            </>
          ) : signedOut ? (
            <Badge variant="warning" size="sm">
              Not signed in
            </Badge>
          ) : cortex?.status === "ok" ? (
            <Badge variant="success" size="sm">
              Signed in
            </Badge>
          ) : cortex?.status === "unreachable" ? (
            <Badge variant="error" size="sm">
              Can't be reached
            </Badge>
          ) : null}
          {signIn.status === "cancelled" ? <span>The sign-in was cancelled.</span> : null}
          {signIn.status === "expired" ? <span>The sign-in took too long.</span> : null}
          {signIn.status === "failed" && signIn.error ? <span>{signIn.error}</span> : null}
        </div>
      }
      control={
        <>
          {waiting ? (
            <Button size="sm" variant="outline" onClick={control.cancelSignIn}>
              Cancel
            </Button>
          ) : signedOut ? (
            <Button size="sm" onClick={control.signIn}>
              <LogInIcon />
              Sign in
            </Button>
          ) : canChangeCortex && cortex?.status === "ok" ? (
            <Button size="sm" variant="ghost" onClick={control.signOut}>
              <LogOutIcon />
              Sign out
            </Button>
          ) : null}
          {canChangeCortex ? (
            <Button size="sm" variant="outline" onClick={() => setEditing(true)}>
              Change
            </Button>
          ) : null}
        </>
      }
    />
  );
}

function CortexAddressForm({
  initial,
  onSave,
  onCancel,
}: {
  initial: string;
  /** Resolves to why it wasn't saved, or null. */
  onSave: (address: string | null) => Promise<string | null>;
  onCancel: (() => void) | null;
}) {
  const [address, setAddress] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const save = async (value: string | null) => {
    setBusy(true);
    setError(null);
    try {
      setError(await onSave(value));
    } finally {
      setBusy(false);
    }
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void save(address);
  };
  return (
    <form className="mt-2 flex flex-col gap-2" onSubmit={submit}>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          size="sm"
          className="min-w-0 flex-1 basis-56"
          aria-label="Cortex address"
          placeholder="cortex.example.com"
          value={address}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => setAddress(event.currentTarget.value)}
        />
        <Button size="sm" type="submit" disabled={busy || !address.trim()}>
          {busy ? <Spinner aria-hidden /> : null}
          {busy ? "Checking…" : "Connect"}
        </Button>
        {onCancel ? (
          <>
            <Button size="sm" variant="ghost" type="button" disabled={busy} onClick={onCancel}>
              Cancel
            </Button>
            <Button size="sm" variant="ghost" type="button" disabled={busy} onClick={() => void save(null)}>
              Forget it
            </Button>
          </>
        ) : null}
      </div>
      {error ? (
        <p role="alert" className="text-sm text-destructive-foreground">
          {error}
        </p>
      ) : null}
    </form>
  );
}

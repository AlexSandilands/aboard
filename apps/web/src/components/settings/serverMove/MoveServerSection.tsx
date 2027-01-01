import {
  beforeTheMove,
  namesOf,
  noTailscaleOn,
  platformName,
  serverCounts,
  type ServerMoveMachine,
} from "@repo/contracts";
import { ExternalLinkIcon, ServerIcon } from "lucide-react";
import { useEffect, useId, useState, type ReactNode } from "react";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Spinner } from "~/components/ui/spinner";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { clearSettledError, readState } from "~/lib/request.logic";
import { openHref } from "~/lib/t3Links";
import { cn } from "~/lib/utils";
import { useBoards } from "~/state/boards";
import { useCurrentServerMove, useServerMovePreview, useStartServerMove } from "~/state/serverMoves";
import { DetailSection } from "../agents/SplitCard";
import { Hint } from "../fleet/parts";
import { SettingsRow } from "../shell/settingsLayout";
import { Refusals } from "./moveParts";
import {
  defaultSignIn,
  httpsAddress,
  machineChoices,
  startBlock,
  startChecked,
  startGate,
  SIGN_IN_LABELS,
  signInOf,
  type NewSignInKind,
  type SignInForm,
} from "./serverMove.logic";
import type { SettingId } from "~/components/settings/shell/settingsIndex.logic";

// Settings › Cortex › Move server (docs/features/server-moves.md#from-the-owners-side): the whole Cortex, every board
// with its devices and machines, to a joined machine or to an empty Cortex at its address, with a week to move back.
// The server's, so it works while every board is archived for the move.

function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <label htmlFor={id} className="text-xs font-medium text-foreground/80">
        {label}
      </label>
      {children(id)}
      {hint ? <Hint>{hint}</Hint> : null}
    </div>
  );
}

function MachinePicker({
  machines,
  picked,
  onPick,
}: {
  machines: ServerMoveMachine[];
  picked: string | null;
  onPick: (machine: ServerMoveMachine) => void;
}) {
  if (machines.length === 0) {
    return <Hint>No other machine has joined. Add one first, or move to a Cortex you installed.</Hint>;
  }
  return (
    <div role="radiogroup" aria-label="Machine" className="flex flex-col gap-1.5">
      {machines.map((machine) => {
        const on = machine.id === picked;
        return (
          <button
            key={machine.id}
            type="button"
            role="radio"
            aria-checked={on}
            disabled={machine.why !== null}
            onClick={() => onPick(machine)}
            className={cn(
              "flex flex-col items-start gap-0.5 rounded-lg border px-3 py-2 text-start transition-colors",
              on ? "border-primary bg-primary/8" : "border-border hover:bg-accent/50",
              "disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-transparent",
            )}
          >
            <span className="flex items-center gap-1.5 font-medium">
              <ServerIcon className="size-3.5 text-muted-foreground" /> {machine.name}
            </span>
            <span className="text-xs break-words text-muted-foreground">
              {machine.why ??
                (machine.host?.tailnetName
                  ? `On your tailnet as ${machine.host.tailnetName}`
                  : `Runs the background service${machine.host ? ` on ${platformName(machine.host.platform)}` : ""}`)}
            </span>
          </button>
        );
      })}
    </div>
  );
}

const BeforeTheMove = ({ before, command, after }: ReturnType<typeof beforeTheMove>) => (
  <>
    {before}
    {command ? <code className="rounded bg-muted px-1 py-0.5 font-mono text-2xs select-all">{command}</code> : null}
    {after}
  </>
);

function SignInFields({
  form,
  onChange,
  machine,
}: {
  form: SignInForm;
  onChange: (next: SignInForm) => void;
  machine: ServerMoveMachine;
}) {
  const set = (patch: Partial<SignInForm>) => onChange({ ...form, ...patch });
  const tailnet = machine.host?.tailnetName ?? null;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <span className="text-xs font-medium text-foreground/80">How you sign in there</span>
        <ToggleGroup
          aria-label="How you sign in there"
          className="flex-wrap"
          value={[form.kind]}
          onValueChange={(next) => {
            const kind = next[0] as NewSignInKind | undefined;
            if (!kind) return;
            // Tailscale's address is the machine's tailnet name; another way keeps what was typed.
            set({ kind, ...(kind === "tailscale" && tailnet ? { publicUrl: `https://${tailnet}` } : {}) });
          }}
        >
          {(Object.keys(SIGN_IN_LABELS) as NewSignInKind[]).map((kind) => (
            <Toggle key={kind} value={kind} disabled={kind === "tailscale" && noTailscaleOn(machine.host)}>
              {SIGN_IN_LABELS[kind]}
            </Toggle>
          ))}
        </ToggleGroup>
        {form.kind === "tailscale" ? (
          <Hint>
            Anyone signed in to your tailnet as you gets in, and so does any program running as the server&apos;s user
            there: don&apos;t run agents as that user.
          </Hint>
        ) : form.kind === "passkey" ? (
          <Hint>Your passkeys here don&apos;t work there: the move gives a one-time link that adds one.</Hint>
        ) : null}
      </div>
      <Field label="Its address" hint={<BeforeTheMove {...beforeTheMove(form.kind, machine.host, form.publicUrl)} />}>
        {(id) => (
          <Input
            id={id}
            size="sm"
            inputMode="url"
            autoComplete="url"
            placeholder={tailnet ? `https://${tailnet}` : "https://cortex.example.com"}
            value={form.publicUrl}
            aria-invalid={form.publicUrl !== "" && "problem" in httpsAddress(form.publicUrl)}
            onChange={(e) => set({ publicUrl: e.target.value })}
          />
        )}
      </Field>
      {form.kind === "passkey" ? null : (
        <Field label="Your email">
          {(id) => (
            <Input
              id={id}
              size="sm"
              type="email"
              autoComplete="email"
              value={form.ownerEmail}
              onChange={(e) => set({ ownerEmail: e.target.value })}
            />
          )}
        </Field>
      )}
      {form.kind === "oidc" ? (
        <>
          <Field label="Issuer">
            {(id) => (
              <Input
                id={id}
                size="sm"
                inputMode="url"
                placeholder="https://id.example.com"
                value={form.oidcIssuer}
                onChange={(e) => set({ oidcIssuer: e.target.value })}
              />
            )}
          </Field>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Client id">
              {(id) => (
                <Input
                  id={id}
                  size="sm"
                  value={form.oidcClientId}
                  onChange={(e) => set({ oidcClientId: e.target.value })}
                />
              )}
            </Field>
            <Field label="Client secret">
              {(id) => (
                <Input
                  id={id}
                  size="sm"
                  type="password"
                  autoComplete="off"
                  value={form.oidcClientSecret}
                  onChange={(e) => set({ oidcClientSecret: e.target.value })}
                />
              )}
            </Field>
          </div>
        </>
      ) : null}
      {form.kind === "workos" ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="API key">
            {(id) => (
              <Input
                id={id}
                size="sm"
                type="password"
                autoComplete="off"
                value={form.workosApiKey}
                onChange={(e) => set({ workosApiKey: e.target.value })}
              />
            )}
          </Field>
          <Field label="Client id">
            {(id) => (
              <Input
                id={id}
                size="sm"
                value={form.workosClientId}
                onChange={(e) => set({ workosClientId: e.target.value })}
              />
            )}
          </Field>
        </div>
      ) : null}
    </div>
  );
}

type Where = "machine" | "address";

function MoveServerDialog({
  onClose,
  onStarted,
}: {
  onClose: () => void;
  onStarted: (allowUrl: string | null) => void;
}) {
  const preview = useServerMovePreview();
  const current = useCurrentServerMove();
  const start = useStartServerMove();
  const machines = preview.data ? machineChoices(preview.data) : [];
  const [where, setWhere] = useState<Where>("machine");
  const [pickedId, setPickedId] = useState<string | null>(null);
  const [form, setForm] = useState<SignInForm | null>(null);
  // Whether the owner has typed in a sign-in field, not just picked a kind: until then a missing email isn't an error.
  const [typed, setTyped] = useState(false);
  const [typedUrl, setTypedUrl] = useState("");
  // The first machine that can take it, until the owner picks another.
  const picked = machines.find((m) => m.id === pickedId) ?? machines.find((m) => m.why === null) ?? null;
  const signIn = picked ? (form ?? defaultSignIn(picked.host)) : null;
  const checked =
    where === "machine" ? (signIn ? signInOf(signIn, picked?.host ?? null) : null) : httpsAddress(typedUrl);
  const block = startBlock(preview, current);
  // Asking again where a move stands, just before starting: both buttons wait for it.
  const [checking, setChecking] = useState(false);
  // While it starts, nothing in the dialog moves: not its fields, Cancel, Escape or a second press.
  const busy = checking || start.isPending;
  const [gate] = useState(startGate);
  // A start whose read is still out when the dialog goes away posts nothing.
  useEffect(() => gate.drop, [gate]);
  // What it would start changed: an attempt still out is dropped, and an old refusal goes.
  const edited = () => {
    gate.drop();
    clearSettledError(start);
  };
  const close = () => {
    if (busy) return;
    gate.drop();
    onClose();
  };
  const ready = block === null && !busy && checked !== null && !("problem" in checked);
  const submit = () => {
    if (!ready) return;
    const target =
      where === "machine" && picked && checked && "signIn" in checked
        ? { kind: "machine" as const, machineId: picked.id, signIn: checked.signIn }
        : checked && "url" in checked
          ? { kind: "address" as const, url: checked.url }
          : null;
    if (!target) return;
    setChecking(true);
    void startChecked(
      () => current.refetch(),
      () =>
        start.mutate(
          { target },
          {
            onSuccess: ({ allowUrl }) => {
              if (allowUrl) openHref(allowUrl);
              onStarted(allowUrl);
            },
          },
        ),
      gate.next(),
    ).finally(() => setChecking(false));
  };
  const problem = checked && "problem" in checked && (where === "address" ? typedUrl : typed) ? checked.problem : null;
  return (
    <Dialog open onOpenChange={(next) => !next && close()}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Move this server</DialogTitle>
          <DialogDescription>
            Every board, device and machine goes to the new host. You can keep working while the images are copied; then
            boards are read-only while the rest goes. You can move back for a week.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="text-sm">
          {/* Locked while it starts: an edit then would lose the reply's permission link, or start a second move. */}
          <fieldset disabled={busy} className="flex min-w-0 flex-col gap-4">
            <ToggleGroup
              aria-label="Where to"
              value={[where]}
              onValueChange={(next) => {
                if (next[0] === "machine" || next[0] === "address") setWhere(next[0]);
                edited();
              }}
            >
              <Toggle value="machine">A joined machine</Toggle>
              <Toggle value="address">A Cortex you installed</Toggle>
            </ToggleGroup>
            {preview.error || current.error ? (
              // A failure comes first: the counts read before it may no longer stand.
              <div
                role="alert"
                className="flex flex-wrap items-center justify-between gap-2 text-destructive-foreground"
              >
                <span className="min-w-0">
                  Couldn&apos;t read the server. {(preview.error ?? current.error)?.message}
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={preview.isFetching || current.isFetching}
                  onClick={() => {
                    // Both: a move may have started in another window since the dialog read it.
                    void preview.refetch();
                    void current.refetch();
                  }}
                >
                  Try again
                </Button>
              </div>
            ) : block === "moving" ? (
              <p role="alert">A move is already under way.</p>
            ) : preview.data && !preview.isFetching ? (
              <p>
                <span className="font-medium">Moves:</span> {serverCounts(preview.data)}.
              </p>
            ) : (
              <p className="flex items-center gap-2 text-muted-foreground">
                <Spinner className="size-3.5" /> Asking the machines…
              </p>
            )}
            {where === "machine" ? (
              preview.data ? (
                <>
                  <MachinePicker
                    machines={machines}
                    picked={picked?.id ?? null}
                    onPick={(machine) => {
                      setPickedId(machine.id);
                      setForm(null);
                      setTyped(false);
                      edited();
                    }}
                  />
                  {picked && signIn ? (
                    <SignInFields
                      form={signIn}
                      machine={picked}
                      onChange={(next) => {
                        if (next.kind === signIn.kind) setTyped(true);
                        setForm(next);
                        edited();
                      }}
                    />
                  ) : null}
                </>
              ) : null
            ) : (
              <Field label="The new Cortex's address" hint="An empty Cortex you've signed in to as its owner.">
                {(id) => (
                  <Input
                    id={id}
                    size="sm"
                    inputMode="url"
                    autoComplete="url"
                    placeholder="https://cortex.example.com"
                    value={typedUrl}
                    aria-invalid={problem !== null}
                    onChange={(e) => {
                      setTypedUrl(e.target.value);
                      edited();
                    }}
                    onKeyDown={(e) => e.key === "Enter" && submit()}
                  />
                )}
              </Field>
            )}
            {problem ? (
              <p role="alert" className="text-xs text-destructive-foreground">
                {problem}
              </p>
            ) : null}
            {preview.data && block !== "preview" && preview.data.refusals.length > 0 ? (
              <>
                <Refusals refusals={preview.data.refusals} tone="warning" />
                <Hint>
                  You can start now, as the images go first. If this is still going on then, the move is on hold until
                  you try again.
                </Hint>
              </>
            ) : null}
            {start.error ? (
              <p role="alert" className="font-medium text-destructive-foreground">
                {start.error.message}
              </p>
            ) : null}
          </fieldset>
        </DialogPanel>
        <DialogFooter>
          <Button size="sm" variant="outline" disabled={busy} onClick={close}>
            Cancel
          </Button>
          <Button size="sm" disabled={!ready} onClick={submit}>
            {busy
              ? "Starting…"
              : where === "machine"
                ? `Move to ${picked?.name ?? "the machine"}`
                : "Continue on the new Cortex"}
            {where === "address" ? <ExternalLinkIcon /> : null}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/** Offers moving the whole server to another host. Where a move stands is the page's own line (MoveLine). */
export function MoveServerSection({ onStarted }: { onStarted: (allowUrl: string | null) => void }) {
  const boards = useBoards();
  const owner = boards.data?.canManage === true;
  const current = useCurrentServerMove(owner);
  const preview = useServerMovePreview(owner);
  const [open, setOpen] = useState(false);
  if (!owner) return null;
  const read = readState(current);
  // Only once the server said no move is under way: a failed read is not "none", and a second start cancels one.
  if (read !== "failed" && (read !== "known" || current.data?.move || current.data?.movedTo)) return null;
  const able = preview.data?.onThisComputer ? preview.data.machines.filter((m) => m.why === null) : [];
  return (
    <div id={"server.moves" satisfies SettingId} className="scroll-mt-4">
      <DetailSection title="Move server">
        {read === "failed" ? (
          <SettingsRow
            title="Couldn't read where a move stands"
            description={current.error?.message}
            control={
              <Button size="sm" variant="outline" disabled={current.isFetching} onClick={() => void current.refetch()}>
                Try again
              </Button>
            }
          />
        ) : (
          <SettingsRow
            id="server.moves.move"
            title="To another machine or Cortex"
            description={
              able.length > 0
                ? `Your boards stop when this computer sleeps. ${namesOf(
                    able.map((m) => m.name),
                    "disjunction",
                  )} could run them instead.`
                : undefined
            }
            control={
              <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
                <ServerIcon /> Move…
              </Button>
            }
          />
        )}
      </DetailSection>
      {open ? (
        <MoveServerDialog
          onClose={() => setOpen(false)}
          onStarted={(url) => {
            setOpen(false);
            onStarted(url);
          }}
        />
      ) : null}
    </div>
  );
}

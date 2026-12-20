import type {
  ArrivedServerView,
  BoardMoveRefusal,
  CurrentServerMove,
  ServerMoveMachine,
  ServerMoveView,
} from "@repo/contracts";
import { CopyIcon, ExternalLinkIcon, ServerIcon, Undo2Icon } from "lucide-react";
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
import { toastManager } from "~/components/ui/toast";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { clearSettledError, readState } from "~/lib/request.logic";
import { openHref } from "~/lib/t3Links";
import { cn } from "~/lib/utils";
import { useBoards } from "~/state/boards";
import {
  useCurrentServerMove,
  useDeleteOldServer,
  useDismissServerMove,
  useServerMoveAction,
  useServerMovePreview,
  useStartServerMove,
} from "~/state/serverMoves";
import { Callout, Hint } from "../fleet/parts";
import { useOpenSettings } from "../shell/settingsNavigation";
import { SettingsGroup, SettingsRow, SettingsSection } from "../shell/settingsLayout";
import {
  beforeTheMove,
  dayOf,
  defaultSignIn,
  httpsAddress,
  machineChoices,
  noTailscaleOn,
  moveActions,
  moveFraction,
  namesOf,
  offersAlwaysOn,
  platformName,
  runnerLine,
  serverCounts,
  startBlock,
  startChecked,
  startGate,
  SIGN_IN_LABELS,
  signInOf,
  stageLine,
  verifyProblems,
  type NewSignInKind,
  type SignInForm,
} from "./serverMove.logic";

// Settings › Server › Move server (docs/features/server-moves.md#from-the-owners-side): the whole Cortex, every board
// with its devices and machines, to a joined machine or to an empty Cortex at its address, with a week to move back.
// The server's, so it works while every board is archived for the move.

const copy = (text: string) => {
  navigator.clipboard.writeText(text).then(
    () => toastManager.add({ type: "success", title: "Copied", description: text }),
    () => toastManager.add({ type: "error", title: "Couldn't copy it", description: text }),
  );
};

const Refusals = ({ refusals }: { refusals: BoardMoveRefusal[] }) =>
  refusals.map((refusal) => (
    <Callout key={refusal.kind} tone="error">
      <p className="font-medium">{refusal.message}</p>
      {refusal.items.length > 0 ? (
        <details className="text-xs">
          <summary className="cursor-pointer">
            {refusal.items.length === 1 ? "1 item" : `${refusal.items.length} items`}
          </summary>
          <ul className="list-disc ps-5">
            {refusal.items.map((item) => (
              <li key={item} className="break-words">
                {item}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </Callout>
  ));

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
    return <Hint>No other machine has joined. Add one under Fleet, or move to a Cortex you installed.</Hint>;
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
            Every board, device and machine goes to the new host. Boards are read-only while it moves, and you can move
            back for a week.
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
            {preview.data && block !== "preview" ? <Refusals refusals={preview.data.refusals} /> : null}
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

function Runners({ move }: { move: ServerMoveView }) {
  if (move.runners.length === 0) return null;
  return (
    <div className="flex flex-col gap-1">
      <span className="text-xs font-medium text-foreground/80">Machines</span>
      <ul className="flex flex-col gap-0.5 text-xs">
        {move.runners.map((runner) => (
          <li key={runner.id} className="flex flex-wrap items-baseline gap-x-1.5">
            <span
              aria-hidden
              className={cn(
                "inline-block size-2 shrink-0 rounded-full",
                runner.connected ? "bg-success" : runner.state === "moved" ? "bg-warning" : "bg-destructive",
              )}
            />
            <span className="font-medium">{runner.name}</span>
            <span className="text-muted-foreground">{runnerLine(runner)}</span>
          </li>
        ))}
      </ul>
      {move.connectCommand && move.runners.some((r) => !r.connected) ? (
        <div className="flex flex-col gap-1">
          <Hint>A machine that didn&apos;t follow joins the new host with this, run on it:</Hint>
          <div className="flex items-center gap-1.5">
            <code className="min-w-0 flex-1 truncate rounded bg-muted px-2 py-1 font-mono text-xs">
              {move.connectCommand}
            </code>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label="Copy the command"
              onClick={() => copy(move.connectCommand!)}
            >
              <CopyIcon />
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function MoveProgress({ move, allowUrl }: { move: ServerMoveView; allowUrl: string | null }) {
  const retry = useServerMoveAction("retry");
  const cancel = useServerMoveAction("cancel");
  const finish = useServerMoveAction("finish");
  const rollback = useServerMoveAction("rollback");
  const dismiss = useDismissServerMove();
  const can = moveActions(move);
  const fraction = moveFraction(move);
  const error = retry.error ?? cancel.error ?? finish.error ?? rollback.error ?? dismiss.error;
  const busy = !can.finish && !can.dismiss && move.stage !== "done" && move.stage !== "allowing";
  const problems = move.stage === "verifying" ? verifyProblems(move) : [];
  return (
    <SettingsRow
      id="server.moves.progress"
      title={<span className="break-all">The server to {move.to}</span>}
      description={
        <span role="status" className="flex items-center gap-1.5">
          {busy && move.stage !== "waiting" ? <Spinner className="size-3" /> : null}
          {stageLine(move)}
        </span>
      }
      control={
        <>
          {move.stage === "allowing" && allowUrl ? (
            <Button size="sm" variant="outline" onClick={() => openHref(allowUrl)}>
              Open it <ExternalLinkIcon />
            </Button>
          ) : null}
          {can.retry ? (
            <Button size="sm" variant="outline" disabled={retry.isPending} onClick={() => retry.mutate(move.id)}>
              Try again now
            </Button>
          ) : null}
          {can.cancel ? (
            <Button size="sm" variant="outline" disabled={cancel.isPending} onClick={() => cancel.mutate(move.id)}>
              {cancel.isPending ? "Cancelling…" : move.stage === "rolling-back" ? "Stop and run here" : "Cancel move"}
            </Button>
          ) : null}
          {can.dismiss ? (
            <Button size="sm" variant="ghost" disabled={dismiss.isPending} onClick={() => dismiss.mutate(move.id)}>
              Dismiss
            </Button>
          ) : null}
        </>
      }
    >
      <div className="mt-3 flex flex-col gap-3 text-sm">
        {fraction !== null ? (
          <div
            role="progressbar"
            aria-label="Copied"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(fraction * 100)}
            className="h-1.5 overflow-hidden rounded-full bg-muted"
          >
            <div
              className="h-full rounded-full bg-primary transition-[width]"
              style={{ width: `${fraction * 100}%` }}
            />
          </div>
        ) : null}
        {move.error && move.stage !== "done" ? (
          <Callout tone={move.stage === "waiting" ? "warning" : "error"}>
            <p className="break-words">{move.error}</p>
            {move.stage === "failed" ? (
              <p className="text-xs">Every board here is on again, as it was. Fix what it says and move it again.</p>
            ) : null}
          </Callout>
        ) : null}
        <Refusals refusals={move.refusals} />
        {move.stage === "allowing" ? (
          <Hint>
            Say yes on the new Cortex, signed in as its owner, within ten minutes. Your browser comes back here and the
            copy starts.
          </Hint>
        ) : null}
        {move.setupLink &&
        !move.ownerSignedIn &&
        !["done", "rolled-back", "failed", "cancelled"].includes(move.stage) ? (
          <Callout tone="warning">
            <p>
              Your passkeys here don&apos;t work at {move.address ?? "the new address"}. Add one there with this link:
              it works once, for 30 minutes.
            </p>
            <div className="flex flex-wrap gap-2">
              <Button size="xs" onClick={() => openHref(move.setupLink!)}>
                Add a passkey there <ExternalLinkIcon />
              </Button>
              <Button size="xs" variant="outline" onClick={() => copy(move.setupLink!)}>
                <CopyIcon /> Copy link
              </Button>
            </div>
          </Callout>
        ) : null}
        {move.stage === "verifying" ? (
          <>
            <p>
              The server runs at{" "}
              <a
                className="font-medium break-all underline"
                href={move.address ?? "#"}
                target="_blank"
                rel="noreferrer"
              >
                {move.address}
              </a>
              . Open it, sign in, and check your boards are there.
            </p>
            <Runners move={move} />
            {problems.length > 0 ? (
              <Callout tone="warning">
                {problems.map((p) => (
                  <p key={p}>{p}</p>
                ))}
              </Callout>
            ) : null}
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                disabled={finish.isPending || rollback.isPending}
                onClick={() => finish.mutate(move.id)}
              >
                {finish.isPending ? "Finishing…" : "Finish the move"}
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={finish.isPending || rollback.isPending}
                onClick={() => rollback.mutate(move.id)}
              >
                <Undo2Icon /> {rollback.isPending ? "Rolling back…" : "Roll back"}
              </Button>
            </div>
            <Hint>
              Roll back turns this server on again and sends your machines back to it. Changes made on the new host are
              lost.
            </Hint>
          </>
        ) : null}
        {move.stage === "done" ? (
          <Callout tone="success">
            <p>
              The server is at{" "}
              <a
                className="font-medium break-all underline"
                href={move.address ?? "#"}
                target="_blank"
                rel="noreferrer"
              >
                {move.address}
              </a>{" "}
              now.
            </p>
            {move.keptUntil ? (
              <p className="text-xs">
                This copy stays here, archived and read-only, until {dayOf(move.keptUntil)}. Until then, Move back is in
                the new host&apos;s settings.
              </p>
            ) : null}
          </Callout>
        ) : null}
        {move.stage === "rolled-back" ? (
          <Callout tone="success">
            <p>
              The server is here again, with every board on. The new host is read-only, and your devices, apps and
              passkeys from here no longer open it.
            </p>
          </Callout>
        ) : null}
        {move.stage === "done" ? <Runners move={move} /> : null}
        {error ? (
          <p role="alert" className="font-medium text-destructive-foreground">
            {error.message}
          </p>
        ) : null}
      </div>
    </SettingsRow>
  );
}

/** On the host the server moved to: Move back within the week, then deleting the copy it left. */
function Arrived({ arrived, onStarted }: { arrived: ArrivedServerView; onStarted: (allowUrl: string | null) => void }) {
  const start = useStartServerMove();
  const deleteOld = useDeleteOldServer();
  const [asking, setAsking] = useState(false);
  const from = arrived.machine ?? arrived.from;
  return (
    <SettingsRow
      id="server.moves.arrived"
      title={<span className="break-all">Moved here from {from}</span>}
      description={
        arrived.canMoveBack
          ? `The copy it left stays there, archived, until ${dayOf(arrived.keptUntil)}. Until then you can move back.`
          : arrived.oldDeleted
            ? "The copy it left was deleted."
            : `Its week ended ${dayOf(arrived.keptUntil)}.`
      }
      control={
        arrived.canMoveBack ? (
          <Button size="sm" variant="outline" disabled={start.isPending} onClick={() => setAsking(true)}>
            <Undo2Icon /> Move back…
          </Button>
        ) : arrived.canDeleteOld ? (
          <Button
            size="sm"
            variant="outline"
            disabled={deleteOld.isPending}
            onClick={() => deleteOld.mutate(arrived.moveId)}
          >
            {deleteOld.isPending ? "Deleting…" : "Delete the old copy"}
          </Button>
        ) : null
      }
    >
      {(start.error ?? deleteOld.error) ? (
        <p role="alert" className="mt-2 text-sm font-medium text-destructive-foreground">
          {(start.error ?? deleteOld.error)!.message}
        </p>
      ) : null}
      {asking ? (
        <Dialog open onOpenChange={(next) => !next && !start.isPending && setAsking(false)}>
          <DialogPopup className="max-w-md">
            <DialogHeader>
              <DialogTitle>Move back to {from}?</DialogTitle>
              <DialogDescription>
                The server, with everything that changed here since, is copied back over the copy it left there. This
                host is archived and stays a week, like the first move.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button size="sm" variant="outline" disabled={start.isPending} onClick={() => setAsking(false)}>
                Cancel
              </Button>
              <Button
                size="sm"
                disabled={start.isPending}
                onClick={() =>
                  start.mutate(
                    { target: { kind: "back" } },
                    {
                      onSuccess: ({ allowUrl }) => {
                        setAsking(false);
                        onStarted(allowUrl);
                      },
                    },
                  )
                }
              >
                {start.isPending ? "Starting…" : "Move back"}
              </Button>
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      ) : null}
    </SettingsRow>
  );
}

function MovedAway({ movedTo }: { movedTo: NonNullable<CurrentServerMove["movedTo"]> }) {
  return (
    <SettingsRow
      id="server.moves.moved-away"
      title={<span className="break-all">This server moved to {movedTo.address}</span>}
      description={`It stays here, archived and read-only, until ${dayOf(movedTo.until)}. Move back is on the new host.`}
      control={
        <Button size="sm" variant="outline" onClick={() => openHref(movedTo.address)}>
          Open it <ExternalLinkIcon />
        </Button>
      }
    />
  );
}

/** Moves the whole server to another host, follows the move once it has started, and offers Move back after one. */
export function MoveServerSection() {
  const boards = useBoards();
  const owner = boards.data?.canManage === true;
  const current = useCurrentServerMove(owner);
  const preview = useServerMovePreview(owner);
  const [open, setOpen] = useState(false);
  // The address the owner allows the move at, kept to open again while it waits.
  const [allowUrl, setAllowUrl] = useState<string | null>(null);
  if (!owner) return null;
  const read = readState(current);
  const { move = null, arrived = null, movedTo = null } = current.data ?? {};
  const alwaysOn = preview.data ? offersAlwaysOn(preview.data) : false;
  // Only once the server said no move is under way: a failed read is not "none", and a second start cancels one.
  const showOffer = read === "known" && !move && !movedTo;
  return (
    <SettingsSection title="Move server">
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
      ) : null}
      {movedTo && !move ? <MovedAway movedTo={movedTo} /> : null}
      {move ? <MoveProgress move={move} allowUrl={allowUrl} /> : null}
      {arrived && !move ? <Arrived arrived={arrived} onStarted={setAllowUrl} /> : null}
      {showOffer ? (
        <SettingsRow
          id="server.moves.move"
          title={alwaysOn ? "Put your server on an always-on machine" : "To another machine or Cortex"}
          description={alwaysOn ? "Your boards stop when this computer sleeps." : undefined}
          control={
            <Button size="sm" variant={alwaysOn ? "default" : "outline"} onClick={() => setOpen(true)}>
              <ServerIcon /> Move…
            </Button>
          }
        />
      ) : null}
      {open ? (
        <MoveServerDialog
          onClose={() => setOpen(false)}
          onStarted={(url) => {
            setAllowUrl(url);
            setOpen(false);
          }}
        />
      ) : null}
    </SettingsSection>
  );
}

/**
 * Under Fleet, on a server that runs on this computer once a machine that could take it has joined: points at Move
 * server, where the move starts. Nothing while a move is under way or after one.
 */
export function AlwaysOnOffer() {
  const boards = useBoards();
  const owner = boards.data?.canManage === true;
  const preview = useServerMovePreview(owner);
  const current = useCurrentServerMove(owner);
  const openSettings = useOpenSettings();
  if (!owner || !preview.data || !offersAlwaysOn(preview.data)) return null;
  if (!current.data || current.data.move || current.data.movedTo) return null;
  const names = preview.data.machines.filter((m) => m.why === null).map((m) => m.name);
  return (
    <SettingsGroup>
      <SettingsRow
        id="server.fleet.always-on"
        title="Put your server on an always-on machine"
        description={`Your server runs on this computer, so your boards stop when it sleeps. ${namesOf(names, "disjunction")} can run it instead, with every board, device and machine.`}
        control={
          <Button size="sm" variant="outline" onClick={() => openSettings("server.moves.move", { highlight: true })}>
            <ServerIcon /> Move server…
          </Button>
        }
      />
    </SettingsGroup>
  );
}

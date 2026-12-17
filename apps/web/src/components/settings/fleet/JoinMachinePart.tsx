import { SERVER_LAUNCHER_NAME, brandEnv, type FleetResponse, type Machine } from "@repo/contracts";
import { useId, useState, type ReactNode } from "react";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Spinner } from "~/components/ui/spinner";
import { useNow } from "~/hooks/useNow";
import { boardBase } from "~/lib/boardAddress";
import type { JoinCode } from "~/state/joinCodes";
import { CommandSnippet, CopyButton, StatusDot } from "../settingsLayout";
import { canJoinAt, connectCommand, countdown, joinStep, joinUrlFrom, type JoinStep } from "./joinMachine.logic";
import { Callout, Hint } from "./parts";
import { RemoveMachineCallout } from "./RemoveMachine";
import { ReplaceMachineCallout, mayReplace } from "./ReplaceMachine";

const Code = ({ children }: { children: ReactNode }) => <code className="font-mono text-xs">{children}</code>;

/** Why no other computer can connect to this board yet, and the two ways to change it. The board changes neither. */
function NotListening() {
  return (
    <Callout tone="warning">
      <p>
        <strong className="font-semibold">Other computers can&apos;t connect to this board yet.</strong> It answers only
        on the computer it runs on. Change that yourself in one of two ways:
      </p>
      <ul className="flex list-disc flex-col gap-1 ps-4">
        <li>
          <strong className="font-semibold">Over Tailscale:</strong> start the board with{" "}
          <Code>{brandEnv("BIND")}=private</Code>, or <Code>{brandEnv("CORTEX_BIND")}=private</Code> if the background
          service runs it. Other computers can then connect as machines and do nothing else.
        </li>
        <li>
          <strong className="font-semibold">Over https:</strong> put a proxy in front of it that forwards only{" "}
          <Code>/fleet/connect</Code> and <Code>/fleet/join</Code>, and enter its address below.
        </li>
      </ul>
    </Callout>
  );
}

/** What became of the code: who is joining, or who joined and what to do if that isn't right. */
function Outcome({ step, onClose }: { step: JoinStep; onClose: () => void }) {
  const [asking, setAsking] = useState<"remove" | "replace" | null>(null);
  const [replaced, setReplaced] = useState<Machine | null>(null);
  if (step.kind === "waiting") {
    return (
      <p role="status" className="flex items-center gap-2 text-muted-foreground">
        <Spinner className="size-3.5" /> Waiting for the machine…
      </p>
    );
  }
  if (step.kind === "taken") {
    return (
      <div role="status" className="flex flex-col gap-1">
        <p className="flex items-center gap-2">
          <Spinner className="size-3.5" /> {step.name} has used the code and is connecting…
        </p>
        <Hint>
          If it stays like this, run <Code>{SERVER_LAUNCHER_NAME} connect status</Code> on the machine to see why. It
          has 10 minutes to connect; after that, start again with a new code.
        </Hint>
      </div>
    );
  }
  if (step.kind === "ended") return <p role="status">{step.text}</p>;

  const { machine } = step;
  const replaces = machine && mayReplace(machine) ? machine.replaces : null;
  return (
    <div className="flex flex-col gap-3">
      <div role="status" className="flex flex-col gap-1">
        <p className="flex items-center gap-2 font-semibold">
          <StatusDot tone="success" label="Joined" />
          {replaced
            ? `${replaced.name} is replaced`
            : step.again
              ? `${step.name} has joined again`
              : `${step.name} has joined`}
        </p>
        <p className="text-muted-foreground">
          {replaced
            ? "The new install has its name, prefix, settings and tasks. Set up its projects and sign its agents in on its card in the Fleet."
            : step.again
              ? "The board knows this install: it kept its name, prefix and tasks."
              : replaces
                ? `This board already has ${/^[aeiou]/i.test(replaces.name) ? "an" : "a"} “${replaces.name}”, and this isn't the same install, so it got a name of its own.`
                : "Set up its projects and sign its agents in on its card in the Fleet."}
        </p>
      </div>
      {machine && !replaced ? (
        asking === "replace" && mayReplace(machine) ? (
          <ReplaceMachineCallout machine={machine} onReplaced={setReplaced} onCancel={() => setAsking(null)} />
        ) : asking === "remove" ? (
          <RemoveMachineCallout machine={machine} onRemoved={onClose} onCancel={() => setAsking(null)} />
        ) : (
          <>
            {replaces ? (
              <p>
                {replaces.refusal
                  ? `If it is the same computer, wiped or reinstalled, it can take the old ${replaces.name}'s place, but not yet. ${replaces.refusal}`
                  : `If it is the same computer, wiped or reinstalled, it can take the old ${replaces.name}'s place and get its tasks.`}
              </p>
            ) : null}
            <div className="flex flex-wrap items-center gap-2">
              {replaces && !replaces.refusal ? (
                <Button size="xs" onClick={() => setAsking("replace")}>
                  Replace the old {replaces.name}…
                </Button>
              ) : null}
              <Button size="xs" variant="outline" onClick={() => setAsking("remove")}>
                Remove {machine.name}…
              </Button>
              <Hint>Not the machine you meant? Remove it.</Hint>
            </div>
          </>
        )
      ) : null}
    </div>
  );
}

/**
 * Adding a machine that opens the connection itself (docs/features/fleet.md#joining-with-a-code): the two commands to
 * run there, the second with a code, and what becomes of the code.
 */
export function JoinMachinePart({ data, join, onClose }: { data: FleetResponse; join: JoinCode; onClose: () => void }) {
  const { code } = join;
  const step = joinStep(join, data.machines);
  const open = code !== null && step.kind === "waiting";
  const now = useNow(1_000, open);
  // A local Cortex's tailnet address is only a suggestion: an https proxy in front of it works too.
  const [typed, setTyped] = useState(data.joinAddress.url ?? "");
  const addressId = useId();
  const url = joinUrlFrom(data.joinAddress.fixed ? (data.joinAddress.url ?? "") : typed);
  const ready = canJoinAt(url, data.joinAddress);

  const newCode = (label: string, variant: "default" | "outline") => (
    <Button size="xs" variant={variant} disabled={!ready || join.making} onClick={join.make}>
      {join.making ? "Making a code…" : label}
    </Button>
  );
  const failure = join.error ? (
    <p role="alert" className="text-destructive-foreground">
      {join.error.message}
    </p>
  ) : null;

  // Once somebody has used it, the commands have done their work.
  if (code && step.kind !== "waiting") {
    return (
      <>
        <Outcome key={code.id} step={step} onClose={onClose} />
        {failure}
        {step.kind === "ended" ? <div>{newCode("New code", "default")}</div> : null}
      </>
    );
  }
  return (
    <>
      {data.joinAddress.listens ? null : <NotListening />}
      <ol className="flex flex-col gap-4">
        <li className="flex min-w-0 flex-col gap-1.5">
          <span>1. On the machine, install the runner, unless it is there already:</span>
          {data.releaseAvailable ? (
            <CommandSnippet command={data.installCommand} />
          ) : (
            <Hint>
              This board runs from source, so there is no release for an install command to download. Install a runner
              of this version yourself.
            </Hint>
          )}
        </li>
        <li className="flex min-w-0 flex-col gap-2.5">
          <span>2. Then connect it to this board:</span>
          {data.joinAddress.fixed ? null : (
            <div className="flex min-w-0 flex-col gap-1">
              <label htmlFor={addressId} className="text-xs font-medium text-foreground/80">
                This board&apos;s address, as the machine reaches it
              </label>
              <Input
                id={addressId}
                size="sm"
                value={typed}
                placeholder="https://board.example.com"
                spellCheck={false}
                onChange={(e) => setTyped(e.target.value)}
              />
              <Hint>
                {data.joinAddress.url
                  ? "Filled in with its Tailscale address. An https address works too; plain http on a home network doesn't."
                  : "This computer has no Tailscale address. Enter an https address that leads to this board."}
              </Hint>
            </div>
          )}
          {code && url ? (
            <>
              <CommandSnippet wrap command={connectCommand(`${url}${boardBase}`, code.code)} />
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                <span className="flex items-center gap-1">
                  <code className="font-mono text-base font-semibold tracking-wider">{code.code}</code>
                  <CopyButton text={code.code} label="Copy code" />
                </span>
                <span className="text-xs text-muted-foreground">
                  Works once. Expires in <span className="tabular-nums">{countdown(code.expiresAt, now)}</span>.
                </span>
                <span className="ms-auto">{newCode("New code", "outline")}</span>
              </div>
            </>
          ) : (
            <div>{newCode("Get a code", "default")}</div>
          )}
        </li>
      </ol>
      {failure}
      {open ? (
        <div className="flex flex-col gap-1 border-t border-border/50 pt-3">
          <Outcome step={step} onClose={onClose} />
          <Hint>Keep this window open: closing it cancels the code.</Hint>
        </div>
      ) : null}
    </>
  );
}

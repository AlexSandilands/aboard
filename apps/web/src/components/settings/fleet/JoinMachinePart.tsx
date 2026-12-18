import { SERVER_LAUNCHER_NAME, brandEnv, type FleetResponse, type Machine } from "@repo/contracts";
import { useId, useState, type ReactNode } from "react";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Spinner } from "~/components/ui/spinner";
import { useNow } from "~/hooks/useNow";
import { boardBase } from "~/lib/boardAddress";
import type { JoinCode } from "~/state/joinCodes";
import { CommandSnippet, CopyButton, InfoHover, StatusDot } from "../settingsLayout";
import { canJoinAt, countdown, joinCommand, joinStep, joinUrlFrom, type JoinStep } from "./joinMachine.logic";
import { Hint } from "./parts";
import { RemoveMachineCallout } from "./RemoveMachine";
import { ReplaceMachineCallout, mayReplace } from "./ReplaceMachine";

const Code = ({ children }: { children: ReactNode }) => <code className="font-mono text-xs">{children}</code>;

/** Why no other computer can connect to this server yet, in a line, and the two ways to change it behind it. */
function NotListening() {
  return (
    <div className="flex flex-wrap items-center gap-1 text-xs text-warning-foreground">
      Other computers can&apos;t reach this server yet.
      <InfoHover label="How to let them">
        <ul className="flex list-disc flex-col gap-1 ps-4">
          <li>
            <strong className="font-semibold">Over Tailscale:</strong> start the server with{" "}
            <Code>{brandEnv("BIND")}=private</Code>, or <Code>{brandEnv("CORTEX_BIND")}=private</Code> if the background
            service runs it.
          </li>
          <li>
            <strong className="font-semibold">Over https:</strong> put a proxy in front of it that forwards only{" "}
            <Code>/fleet/connect</Code> and <Code>/fleet/join</Code>, and enter its address here.
          </li>
        </ul>
      </InfoHover>
    </div>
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
          Stuck? Run <Code>{SERVER_LAUNCHER_NAME} connect status</Code> on the machine.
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
              ? "The server knows this install: it kept its name, prefix and tasks."
              : replaces
                ? `This server already has ${/^[aeiou]/i.test(replaces.name) ? "an" : "a"} “${replaces.name}”, and this isn't the same install, so it got a name of its own.`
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
                <Button size="sm" onClick={() => setAsking("replace")}>
                  Replace the old {replaces.name}…
                </Button>
              ) : null}
              <Button size="sm" variant="outline" onClick={() => setAsking("remove")}>
                Remove {machine.name}…
              </Button>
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
  const command = joinCommand(url, data.joinAddress, code, boardBase);

  const newCode = (label: string, variant: "default" | "outline") => (
    <Button size="sm" variant={variant} disabled={!ready || join.making} onClick={join.make}>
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
      {/* The code first, with what became of it: on a phone it is above the fold. */}
      {code ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <span className="flex items-center gap-1">
            <code className="font-mono text-xl font-semibold tracking-wider">{code.code}</code>
            <CopyButton text={code.code} label="Copy code" />
          </span>
          <span className="text-xs text-muted-foreground">
            Expires in <span className="tabular-nums">{countdown(code.expiresAt, now)}</span>
          </span>
          <span className="ms-auto">{newCode("New code", "outline")}</span>
        </div>
      ) : (
        <div>{newCode("Get a code", "default")}</div>
      )}
      {open && ready ? <Outcome step={step} onClose={onClose} /> : null}
      {failure}
      {/* One test for the command and the warning: never a command for an address the machine can't reach. */}
      {command ? (
        <div className="flex min-w-0 flex-col gap-1.5">
          <span>Run this on the machine:</span>
          <CommandSnippet wrap command={command} />
        </div>
      ) : ready ? null : url === null && data.joinAddress.listens ? (
        <Hint>Enter this server&apos;s address below.</Hint>
      ) : (
        <NotListening />
      )}
      {data.joinAddress.fixed ? null : (
        <div className="flex min-w-0 flex-col gap-1">
          <label htmlFor={addressId} className="text-xs font-medium text-foreground/80">
            This server&apos;s address, as the machine reaches it
          </label>
          <Input
            id={addressId}
            size="sm"
            value={typed}
            placeholder="https://cortex.example.com"
            spellCheck={false}
            onChange={(e) => setTyped(e.target.value)}
          />
        </div>
      )}
      <details className="text-sm">
        <summary className="cursor-pointer text-muted-foreground">Not installed there yet?</summary>
        <div className="mt-2 flex min-w-0 flex-col gap-1.5">
          {data.releaseAvailable ? (
            <CommandSnippet command={data.installCommand} />
          ) : (
            <Hint>This server runs from source: install a runner of this version yourself.</Hint>
          )}
        </div>
      </details>
    </>
  );
}

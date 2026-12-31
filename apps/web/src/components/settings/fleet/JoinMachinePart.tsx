import {
  SERVER_LAUNCHER_NAME,
  brandEnv,
  canJoinAt,
  joinCommands,
  joinUrlFrom,
  type FleetResponse,
  type Machine,
} from "@repo/contracts";
import { useId, useState, type ReactNode } from "react";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Spinner } from "~/components/ui/spinner";
import { useNow } from "~/hooks/useNow";
import { lastingBase } from "~/lib/boardAddress";
import { useHoldsDraft } from "~/lib/drafts";
import type { JoinCode } from "~/state/joinCodes";
import { InfoHover } from "~/components/shared/InfoHover";
import { CommandSnippet, CopyButton, StatusDot } from "../shell/settingsLayout";
import { countdown, joinStep, proxyPaths, type JoinStep } from "./joinMachine.logic";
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
            <strong className="font-semibold">Over Tailscale:</strong> start it with{" "}
            <Code>{brandEnv("CORTEX_BIND")}=private</Code>.
          </li>
          <li>
            <strong className="font-semibold">Over https:</strong> put a proxy in front of it that sends{" "}
            <Code>X-Forwarded-For</Code>, and enter its address here. Have it forward only:
            <ul className="mt-1 flex flex-col gap-0.5">
              {proxyPaths(lastingBase()).map((path) => (
                <li key={path} className="wrap-anywhere">
                  <Code>{path}</Code>
                </li>
              ))}
            </ul>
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
          Stuck? Run <Code>{SERVER_LAUNCHER_NAME} connect status</Code> on the machine. If it has the desktop app
          instead, check that the app is open.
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
            ? "The new install has its name, settings and tasks. Pick it on this page to see what it still needs."
            : step.again
              ? "The server knows this install: it kept its name, settings and tasks."
              : replaces
                ? `This server already has ${/^[aeiou]/i.test(replaces.name) ? "an" : "a"} “${replaces.name}”, and this isn't the same install, so it got a name of its own.`
                : "Pick it on this page to see what it still needs."}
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
 * Adding a machine that opens the connection itself (docs/features/fleet.md#joining-with-a-code): the one line to paste
 * there, with a code in it, and what becomes of the code.
 */
export function JoinMachinePart({ data, join, onClose }: { data: FleetResponse; join: JoinCode; onClose: () => void }) {
  const { code } = join;
  const step = joinStep(join, data.machines);
  const open = code !== null && step.kind === "waiting";
  const now = useNow(1_000, open);
  // A local Cortex's tailnet address is only a suggestion: an https proxy in front of it works too.
  const [typed, setTyped] = useState(data.joinAddress.url ?? "");
  useHoldsDraft(typed !== (data.joinAddress.url ?? ""));
  const addressId = useId();
  const url = joinUrlFrom(data.joinAddress.fixed ? (data.joinAddress.url ?? "") : typed);
  const ready = canJoinAt(url, data.joinAddress);
  const commands = joinCommands(url, data, code, lastingBase());
  // A server run from source has no release to install, so its machines need the runner first.
  const command = commands && (commands.install ?? commands.connect);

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
      {/* One test for the command and the warning: never a command for an address the machine can't reach. */}
      {command ? (
        <div className="flex min-w-0 flex-col gap-1.5">
          {commands.install ? null : (
            <Hint>This server runs from source, so first install a runner of its version there.</Hint>
          )}
          <span>
            {commands.install ? "Paste this line in a terminal there, or over SSH:" : "Run this on the machine:"}
          </span>
          <CommandSnippet wrap command={command} />
          {commands.install ? (
            <Hint>Installs the runner and connects it. For Linux, and Macs with Apple silicon.</Hint>
          ) : null}
          <Hint>
            The board is added to the agents on that machine, for the ones switched on under Providers: its MCP server
            and its skills.
          </Hint>
        </div>
      ) : ready ? null : url === null && data.joinAddress.listens ? (
        <Hint>Enter this server&apos;s address below.</Hint>
      ) : (
        <NotListening />
      )}
      {!code ? (
        <div>{newCode("Get the line to paste", "default")}</div>
      ) : command ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <Outcome step={step} onClose={onClose} />
          <span className="ms-auto flex items-center gap-3 text-xs text-muted-foreground">
            <span>
              Expires in <span className="tabular-nums">{countdown(code.expiresAt, now)}</span>
            </span>
            {newCode("New code", "outline")}
          </span>
        </div>
      ) : null}
      {failure}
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
      {code && commands?.install ? (
        <details className="text-sm">
          <summary className="cursor-pointer text-muted-foreground">Already installed?</summary>
          <div className="mt-2 flex min-w-0 flex-col gap-3">
            <div className="flex min-w-0 flex-col gap-1.5">
              <span>With the runner there, this is enough:</span>
              <CommandSnippet wrap command={commands.connect} />
            </div>
            <p className="flex items-center gap-1">
              The code alone: <code className="ms-1 font-mono">{code.code}</code>
              <CopyButton text={code.code} label="Copy code" />
            </p>
            <p>
              With the desktop app there, open this page in it and click{" "}
              <strong className="font-semibold">Use this computer</strong>.
            </p>
          </div>
        </details>
      ) : null}
    </>
  );
}

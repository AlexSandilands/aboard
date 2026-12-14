import { CLOUD_MCP_NAME, type AddDeviceInput } from "@repo/contracts";
import { useId, useState, type ReactNode } from "react";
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
import { useNow } from "~/hooks/useNow";
import { useDevices, useNewCredential } from "~/state/devices";
import { Hint } from "../fleet/parts";
import { countdown } from "../fleet/joinMachine.logic";
import { CommandSnippet, StatusDot } from "../settingsLayout";
import { boardUrl } from "~/lib/boardAddress";
import { CREDENTIAL_FILE, agentSetups, credentialStep, pipedConnectCommand } from "./devices.logic";

type Kind = Extract<AddDeviceInput["kind"], "client" | "runner">;

const COPY = {
  client: {
    title: "Add an agent",
    description: "An agent app gets a credential of its own for this board, which you can revoke by itself.",
    placeholder: "Claude Code on my laptop",
    waiting: "Waiting for the agent to connect…",
    connected: "is connected",
    expired: "Time is up: no agent used the credential within 10 minutes, so it doesn't work any more.",
  },
  runner: {
    title: "Make a machine's credential by hand",
    description: "For a script that sets a machine up. The code in the Add a machine window is simpler to type.",
    placeholder: "engine",
    waiting: "Waiting for the machine to join…",
    connected: "has joined",
    expired: "Time is up: no machine joined with the credential within 10 minutes, so it doesn't work any more.",
  },
} as const;

const Code = ({ children }: { children: ReactNode }) => <code className="font-mono text-xs">{children}</code>;

/** What to paste into the agent app of the user's choice. */
function AgentSetupPart({ token }: { token: string }) {
  const setups = agentSetups(CLOUD_MCP_NAME, window.location.origin, token);
  const [app, setApp] = useState(setups[0]?.provider);
  const setup = setups.find((s) => s.provider === app);
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <ToggleGroup
        aria-label="Agent app"
        className="max-w-full flex-wrap"
        value={[app ?? "other"]}
        onValueChange={(next) => next[0] && setApp(setups.find((s) => s.provider === next[0])?.provider)}
      >
        {setups.map((s) => (
          <Toggle key={s.provider} value={s.provider}>
            {s.label}
          </Toggle>
        ))}
        <Toggle value="other">Another app</Toggle>
      </ToggleGroup>
      {setup ? (
        <>
          <p>
            {setup.kind === "command" ? (
              "Run this where the agent runs:"
            ) : (
              <>
                Add this to <Code>{setup.file}</Code> where the agent runs, in place of any{" "}
                <Code>{setup.text.split("\n")[0]}</Code> already there:
              </>
            )}
          </p>
          <CommandSnippet wrap command={setup.text} />
          {setup.removeFirst ? (
            <Hint>
              If it says <Code>{CLOUD_MCP_NAME}</Code> already exists, run <Code>{setup.removeFirst}</Code> first.
            </Hint>
          ) : null}
        </>
      ) : (
        <>
          <p>Any app that speaks MCP over HTTP can use this address:</p>
          <CommandSnippet wrap command={`${window.location.origin}/mcp`} />
          <p>with this header:</p>
          <CommandSnippet wrap command={`Authorization: Bearer ${token}`} />
        </>
      )}
      <Hint>
        Then start the agent right away. Adding the server may only save it, and the credential counts as used once the
        agent connects. T3 Code runs these same apps, so set up the one it runs.
      </Hint>
    </div>
  );
}

function MachineSetupPart({ token }: { token: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <p>
        Save the credential on the machine as <Code>{CREDENTIAL_FILE}</Code>:
      </p>
      <CommandSnippet wrap command={token} />
      <p>Then connect with it, and delete the file:</p>
      <CommandSnippet wrap command={pipedConnectCommand(boardUrl())} />
    </div>
  );
}

/**
 * Makes the credential of an agent, or of a machine that is set up by a script, and shows it this once
 * (docs/features/cortex.md#the-devices-page). It is held by this window only, and gone when it closes.
 */
export function AddCredentialDialog({ kind, onClose }: { kind: Kind; onClose: () => void }) {
  const copy = COPY[kind];
  const [name, setName] = useState("");
  const nameId = useId();
  const { made, making, error, make } = useNewCredential();
  const devices = useDevices();
  const now = useNow(1_000, made !== null);
  const step = made ? credentialStep(made.device, devices.data, now) : null;
  const submit = () => name.trim() && make({ kind, name: name.trim() });

  return (
    // A click beside the window mustn't lose a credential that can't be shown again.
    <Dialog open disablePointerDismissal={step === "waiting"} onOpenChange={(next) => !next && onClose()}>
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{copy.title}</DialogTitle>
          <DialogDescription>{copy.description}</DialogDescription>
        </DialogHeader>
        <DialogPanel className="flex flex-col gap-4 text-sm">
          {made === null || step === null ? (
            <div className="flex min-w-0 flex-col gap-1">
              <label htmlFor={nameId} className="text-xs font-medium text-foreground/80">
                Name
              </label>
              <Input
                id={nameId}
                size="sm"
                autoFocus
                autoComplete="off"
                maxLength={80}
                value={name}
                placeholder={copy.placeholder}
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && submit()}
              />
              <Hint>What it is called in the list of devices.</Hint>
            </div>
          ) : step === "waiting" ? (
            <>
              <p className="font-medium">This is the only time the credential is shown.</p>
              {kind === "client" ? <AgentSetupPart token={made.token} /> : <MachineSetupPart token={made.token} />}
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border/50 pt-3">
                <p role="status" className="flex items-center gap-2 text-muted-foreground">
                  <Spinner className="size-3.5" /> {copy.waiting}
                </p>
                <span className="text-xs text-muted-foreground">
                  Stops working in{" "}
                  <span className="tabular-nums">{countdown(made.device.expiresAt ?? made.device.createdAt, now)}</span>{" "}
                  unless it is used.
                </span>
              </div>
            </>
          ) : step === "connected" ? (
            <div role="status" className="flex flex-col gap-1">
              <p className="flex items-center gap-2 font-semibold">
                <StatusDot tone="success" label="Connected" /> {made.device.name} {copy.connected}
              </p>
              <p className="text-muted-foreground">Its credential works from now on, until you revoke it.</p>
            </div>
          ) : (
            <p role="status">
              {step === "expired" ? copy.expired : "The credential doesn't work any more: it was revoked or ran out."}
            </p>
          )}
          {error ? (
            <p role="alert" className="text-destructive-foreground">
              {error.message}
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {made ? "Close" : "Cancel"}
          </Button>
          {step === null ? (
            <Button disabled={!name.trim() || making} onClick={submit}>
              {making ? "Making it…" : "Make a credential"}
            </Button>
          ) : step === "expired" || step === "gone" ? (
            <Button disabled={making} onClick={submit}>
              Make a new one
            </Button>
          ) : null}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

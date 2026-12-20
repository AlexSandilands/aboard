import type { AskSettingsResult } from "@repo/contracts";
import { ChevronDownIcon, SparklesIcon } from "lucide-react";
import type { SyntheticEvent } from "react";
import { Button } from "~/components/ui/button";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "~/components/ui/menu";
import { Spinner } from "~/components/ui/spinner";
import { cn } from "~/lib/utils";
import type { AskStatus } from "./providers.logic";
import { settingsLocation, type SettingsIndexEntry } from "./shell/settingsIndex.logic";

/** The Ask's state, from the mutation: nothing asked yet, waiting for the model, or its reply. */
export type AskState = { kind: "idle" } | { kind: "pending" } | { kind: "done"; result: AskSettingsResult };

/**
 * The first option of the search results: asks the question in the box, answered by whichever provider and model the
 * Ask operation resolves to, which the row names. It holds the whole exchange: the question, a thinking state, then
 * the answer with a Go there button, or why there is none. It is disabled, with the reason and a way to the provider's
 * CLI path or the Providers list, when nothing can run it.
 */
export function SettingsAskRow({
  id,
  question,
  active,
  status,
  state,
  target,
  onActivate,
  onHover,
  onSetUp,
  machines,
  machineId,
  onPickMachine,
}: {
  id: string;
  question: string;
  active: boolean;
  /** What the Ask runs on, or why it can't run. */
  status: AskStatus;
  state: AskState;
  /** The setting the answer points at, when it names one. */
  target: SettingsIndexEntry | null;
  /** Click or Enter: asks, tries again after a failure, or goes to the setting. */
  onActivate: () => void;
  onHover: () => void;
  /** Opens `status.setUp`: the provider's CLI path, or Settings → Agents → Providers. */
  onSetUp: () => void;
  /** The machines it can run on; with more than one, the row offers to pick. */
  machines: readonly { id: string; name: string }[];
  /** The one it runs on. */
  machineId: string | null;
  onPickMachine: (id: string) => void;
}) {
  const { unavailable, warning } = status;
  // Offered wherever the chosen machine is the problem too (its CLI missing, its answer failing), so a pick can be undone.
  const picker =
    machines.length > 1 && machineId ? (
      <MachinePicker machines={machines} machineId={machineId} onPick={onPickMachine} />
    ) : null;
  return (
    // oxlint-disable-next-line jsx-a11y/click-events-have-key-events -- the focused combobox input takes the keys
    <div
      id={id}
      role="option"
      tabIndex={-1}
      aria-selected={active}
      aria-disabled={unavailable !== null || state.kind === "pending"}
      className={cn(
        "rounded-md px-2 py-1.5",
        unavailable === null && state.kind !== "pending" && "cursor-pointer",
        active ? "bg-sidebar-row-active text-sidebar-foreground" : "hover:bg-sidebar-row-hover",
      )}
      onMouseMove={onHover}
      // The input keeps focus, so a click must not blur it before the pick lands.
      onMouseDown={(event) => event.preventDefault()}
      onClick={onActivate}
    >
      <div className="flex items-center gap-1.5 text-sm font-medium text-sidebar-foreground">
        {state.kind === "pending" ? (
          <Spinner aria-hidden size="sm" />
        ) : (
          <SparklesIcon aria-hidden className="size-3.5 shrink-0 text-(--sidebar-icon-color)" />
        )}
        <span className="min-w-0 truncate">{state.kind === "pending" ? "Thinking…" : `Ask: ${question}`}</span>
      </div>
      {unavailable !== null ? (
        <div className="mt-1 space-y-1.5 text-xs text-sidebar-muted-foreground">
          <p>{unavailable}</p>
          {(status.setUp || picker) && (
            <div className="flex flex-wrap items-center gap-1">
              {status.setUp && (
                <Button
                  type="button"
                  size="compact"
                  variant="outline"
                  onClick={(event) => {
                    event.stopPropagation();
                    onSetUp();
                  }}
                >
                  {status.setUp.label}
                </Button>
              )}
              {picker}
            </div>
          )}
        </div>
      ) : state.kind === "idle" ? (
        status.runsOn && (
          // The note is too long for the row: it shows on hover, and screen readers read it in full. The line wraps
          // rather than truncating, so a long model name never hides "with a note".
          <div className="text-xs whitespace-normal text-sidebar-muted-foreground" title={warning ?? undefined}>
            Answered by {status.runsOn}
            {warning && (
              <>
                , with a note<span className="sr-only">: {warning}</span>
              </>
            )}
            {picker}
          </div>
        )
      ) : state.kind === "pending" ? (
        <div role="status" className="text-xs text-sidebar-muted-foreground">
          {status.provider ? `Asking ${status.provider}…` : "Asking…"}
        </div>
      ) : state.result.ok ? (
        <div className="mt-1 space-y-1.5 text-xs">
          <p role="status" className="whitespace-normal text-sidebar-foreground">
            {state.result.answer}
          </p>
          {target ? (
            <div className="flex items-center justify-between gap-2">
              <span className="min-w-0 truncate text-sidebar-muted-foreground">
                {target.title} · {settingsLocation(target)}
              </span>
              <Button
                type="button"
                size="compact"
                className="shrink-0"
                onClick={(event) => {
                  event.stopPropagation();
                  onActivate();
                }}
              >
                Go there
              </Button>
            </div>
          ) : (
            <p className="text-sidebar-muted-foreground">No single setting matches.</p>
          )}
        </div>
      ) : (
        <div role="alert" className="mt-1 text-xs whitespace-normal text-destructive-foreground">
          {state.result.error} <span className="text-sidebar-muted-foreground">Click to try again.</span>
          {picker}
        </div>
      )}
    </div>
  );
}

// The row asks on a click, and the menu's items are inside it as React sees it (its popup is portalled): nothing done in
// the picker may reach the row.
const keep = (event: SyntheticEvent) => event.stopPropagation();

/** Which machine the Ask runs on, when more than one can answer it. */
function MachinePicker({
  machines,
  machineId,
  onPick,
}: {
  machines: readonly { id: string; name: string }[];
  machineId: string;
  onPick: (id: string) => void;
}) {
  return (
    // oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- only stops the row's own handlers
    <span onClick={keep} onMouseDown={keep} onKeyDown={keep}>
      <Menu>
        <MenuTrigger
          render={
            <Button type="button" size="compact" variant="ghost-muted" className="ml-1 h-5 px-1 text-xs">
              Change machine
              <ChevronDownIcon className="size-3" />
            </Button>
          }
        />
        <MenuPopup align="start">
          <MenuRadioGroup value={machineId} onValueChange={(next: string) => onPick(next)}>
            {machines.map((m) => (
              <MenuRadioItem key={m.id} value={m.id}>
                {m.name}
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuPopup>
      </Menu>
    </span>
  );
}

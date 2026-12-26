import type { Machine, MachineProjectView } from "@repo/contracts";
import { CheckIcon, XIcon } from "lucide-react";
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
import { FolderBrowser } from "~/components/machines/FolderBrowser";
import { Spinner } from "~/components/ui/spinner";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { cn } from "~/lib/utils";
import {
  useCheckMachine,
  useCloneMachineProject,
  useMachineFolderCheck,
  useMachineFolderSuggestions,
  useMachineProjects,
  useSetMachineCheckout,
} from "~/state/fleet";
import { asSentence, cloneUrlNote, defaultCloneFolder, setUpBlocked } from "./fleet.logic";
import { Callout } from "./parts";

type Mode = "use" | "clone";

/** How long typing pauses before the machine is asked about the folder. */
const CHECK_DELAY_MS = 400;

function useDebounced(value: string, ms: number): string {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return debounced;
}

/** A check's answer under the field: what was found, or why it can't be used. */
function CheckLine({ ok, text, pending }: { ok: boolean | null; text: string; pending?: boolean }) {
  return (
    <p
      className={cn(
        "flex items-start gap-1.5 text-xs break-words",
        ok === true && "text-success-foreground",
        ok === false && "text-destructive-foreground",
        ok === null && "text-muted-foreground",
      )}
      aria-live="polite"
    >
      {pending ? (
        <Spinner className="mt-0.5 size-3 shrink-0" />
      ) : ok === true ? (
        <CheckIcon className="mt-0.5 size-3.5 shrink-0" />
      ) : ok === false ? (
        <XIcon className="mt-0.5 size-3.5 shrink-0" />
      ) : null}
      <span className="min-w-0">{text}</span>
    </p>
  );
}

interface SetUpCheckoutProps {
  machine: Machine;
  view: MachineProjectView;
  /** What happens once it is set up, for a dialog opened to choose the machine (Run on). */
  then?: string;
  /** Called once the folder is set (`used`), or the clone has started (`cloning`); before `onClose`. */
  onSetUp?: (how: "used" | "cloning") => void;
  onClose: () => void;
}

/** The window Set up is in, for whichever of its contents is shown. */
export function SetUpDialog({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogPopup className="max-w-lg">{children}</DialogPopup>
    </Dialog>
  );
}

export function SetUpCheckoutDialog(props: SetUpCheckoutProps) {
  return (
    <SetUpDialog onClose={props.onClose}>
      <SetUpCheckout {...props} />
    </SetUpDialog>
  );
}

/**
 * Set up before the machine's word on the project is there: still asking, couldn't ask (`error`), or asked and the
 * machine doesn't have the project to set up (`missing` says why).
 */
export function SetUpWaiting({
  machine,
  projectTitle,
  error,
  missing,
  retrying,
  onRetry,
  onClose,
}: {
  machine: Machine;
  projectTitle: string;
  error: string | null;
  missing: string | null;
  retrying: boolean;
  onRetry: () => void;
  onClose: () => void;
}) {
  const problem = error ?? missing;
  return (
    <>
      <DialogHeader>
        <DialogTitle>
          Set up {projectTitle} on {machine.name}
        </DialogTitle>
        <DialogDescription>Agents on {machine.name} need a folder there to work in.</DialogDescription>
      </DialogHeader>
      <DialogPanel className="text-sm">
        {problem === null ? (
          <p role="status" className="flex items-center gap-2 text-muted-foreground">
            <Spinner className="size-4 shrink-0" />
            Asking {machine.name} about its projects…
          </p>
        ) : error !== null ? (
          <Callout tone="error">
            <p role="alert" className="break-words">
              Couldn't read {machine.name}'s projects. {asSentence(error)}
            </p>
          </Callout>
        ) : (
          <p role="status" className="break-words text-muted-foreground">
            {asSentence(problem)}
          </p>
        )}
      </DialogPanel>
      <DialogFooter>
        <Button variant="ghost" onClick={onClose}>
          {problem === null ? "Cancel" : "Close"}
        </Button>
        {problem === null ? null : (
          <Button busy={retrying} onClick={onRetry}>
            {retrying ? "Trying…" : "Try again"}
          </Button>
        )}
      </DialogFooter>
    </>
  );
}

/**
 * Set up a project on a machine (ADR 0019): use a folder that is already a clone of its repository there, checked on
 * the machine as it is typed, or have the machine clone it into a folder the user names. While the machine can't be
 * asked it says why, with Try again, and keeps what was typed.
 */
export function SetUpCheckout({ machine, view, then, onSetUp, onClose }: SetUpCheckoutProps) {
  const [mode, setMode] = useState<Mode>("use");
  // The machine's own folders, listed by it: Cortex has none of the user's to show.
  const [browsing, setBrowsing] = useState(false);
  const projects = useMachineProjects(machine.id);
  const recheck = useCheckMachine();
  const blocked = setUpBlocked(projects, machine);
  const retrying = projects.isFetching || recheck.isPending;
  const retry = () => {
    // A machine that is away is reached for first; its list is read again either way.
    if (machine.connection === "connected") void projects.refetch();
    else recheck.mutate(machine.id, { onSettled: () => void projects.refetch() });
  };
  // Not asked while blocked, so what failed meanwhile is asked again once the machine answers.
  const suggestions = useMachineFolderSuggestions(machine.id, view.projectId, blocked === null);
  const found = suggestions.data?.suggestions ?? [];
  // Until the user types, the folder is the one chosen before, else the first clone found there.
  const [typedPath, setPath] = useState<string | null>(view.path);
  const path = typedPath ?? found[0] ?? "";
  const typed = useDebounced(path.trim(), CHECK_DELAY_MS);
  const check = useMachineFolderCheck(machine.id, view.projectId, mode === "use" ? typed : "", blocked === null);
  // The previous folder's answer, kept while the new one is asked, is shown as pending, never as this folder's.
  const checked = check.data && !check.isPlaceholderData && typed === path.trim() ? check.data : null;

  const [dest, setDest] = useState(view.clone?.path ?? defaultCloneFolder(view.remote));
  const [url, setUrl] = useState(view.cloneUrls[0]?.url ?? "");
  const save = useSetMachineCheckout();
  const clone = useCloneMachineProject();
  const pathId = useId();
  const destId = useId();
  const busy = save.isPending || clone.isPending;
  const error = (mode === "use" ? save.error : clone.error)?.message ?? null;

  const submit = () => {
    if (blocked !== null || busy) return;
    if (mode === "use") {
      if (!checked?.ok) return;
      save.mutate(
        { machineId: machine.id, projectId: view.projectId, path: path.trim() },
        {
          onSuccess: () => {
            onSetUp?.("used");
            onClose();
          },
        },
      );
    } else {
      if (!dest.trim() || !url) return;
      clone.mutate(
        { machineId: machine.id, projectId: view.projectId, path: dest.trim(), url },
        {
          onSuccess: () => {
            onSetUp?.("cloning");
            onClose();
          },
        },
      );
    }
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          Set up {view.title} on {machine.name}
        </DialogTitle>
        <DialogDescription>
          Agents on {machine.name} work in this folder's worktrees, and in the folder itself for scripts and current
          checkout sessions. It must be a clone of {view.remote}.
        </DialogDescription>
        {then ? <p className="rounded-md bg-accent/60 px-2.5 py-1.5 text-xs text-foreground/85">{then}</p> : null}
      </DialogHeader>
      <DialogPanel className="flex flex-col gap-4 text-sm">
        {blocked === null ? null : (
          <Callout tone="error">
            <div className="flex items-start justify-between gap-3">
              <p role="alert" className="min-w-0 break-words">
                {blocked}
              </p>
              <Button size="sm" variant="outline" busy={retrying} onClick={retry}>
                {retrying ? "Trying…" : "Try again"}
              </Button>
            </div>
          </Callout>
        )}
        <ToggleGroup
          aria-label="How to set it up"
          value={[mode]}
          onValueChange={(next) => {
            if (next[0] === "use" || next[0] === "clone") setMode(next[0]);
          }}
        >
          <Toggle value="use">Use a folder</Toggle>
          <Toggle value="clone">Clone into a folder</Toggle>
        </ToggleGroup>

        {mode === "use" ? (
          <div className="flex flex-col gap-2">
            <div className="flex min-w-0 flex-col gap-1">
              <label htmlFor={pathId} className="text-xs font-medium text-foreground/80">
                Folder on {machine.name}
              </label>
              <div className="flex min-w-0 gap-2">
                <Input
                  id={pathId}
                  size="sm"
                  className="min-w-0 flex-1 font-mono"
                  placeholder="~/code/app"
                  spellCheck={false}
                  autoComplete="off"
                  autoFocus
                  value={path}
                  onChange={(e) => setPath(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && submit()}
                />
                <Button
                  size="sm"
                  variant="outline"
                  disabled={blocked !== null}
                  onClick={() => setBrowsing((open) => !open)}
                >
                  Browse…
                </Button>
              </div>
            </div>
            {browsing && blocked === null ? (
              <FolderBrowser
                machineId={machine.id}
                machineName={machine.name}
                start={path}
                onPick={(picked) => {
                  setPath(picked);
                  setBrowsing(false);
                }}
                onCancel={() => setBrowsing(false)}
              />
            ) : null}
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs text-muted-foreground">
                {blocked !== null && !suggestions.data
                  ? null
                  : suggestions.isPending
                    ? `Looking for clones on ${machine.name}…`
                    : found.length > 0
                      ? `Found on ${machine.name}:`
                      : `No clone of ${view.remote} found in ${machine.name}'s home folder.`}
              </span>
              {found.map((folder) => (
                <button
                  key={folder}
                  type="button"
                  onClick={() => setPath(folder)}
                  className={cn(
                    "rounded-full bg-muted px-2 py-0.5 font-mono text-[11px] text-foreground/80 outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring",
                    folder === path.trim() && "bg-accent text-foreground",
                  )}
                >
                  {folder}
                </button>
              ))}
            </div>
            {path.trim() === "" || blocked !== null ? null : checked ? (
              <CheckLine
                ok={checked.ok}
                text={
                  checked.ok
                    ? `A clone of ${view.remote}${checked.branch ? `, on ${checked.branch}` : ""}.`
                    : asSentence(checked.error ?? "That folder can't be used")
                }
              />
            ) : check.error ? (
              <CheckLine ok={false} text={asSentence(check.error.message)} />
            ) : (
              <CheckLine ok={null} pending text={`Checking on ${machine.name}…`} />
            )}
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            <div className="flex min-w-0 flex-col gap-1">
              <label htmlFor={destId} className="text-xs font-medium text-foreground/80">
                Clone into
              </label>
              <Input
                id={destId}
                size="sm"
                className="font-mono"
                spellCheck={false}
                autoComplete="off"
                value={dest}
                onChange={(e) => setDest(e.target.value)}
              />
              <p className="text-xs text-muted-foreground">
                A new or empty folder. {machine.name} makes it and clones there with its own git login.
              </p>
            </div>
            <fieldset className="flex min-w-0 flex-col gap-1.5">
              <legend className="mb-1 text-xs font-medium text-foreground/80">Clone over</legend>
              {view.cloneUrls.map((option) => {
                const note = cloneUrlNote(option, machine.name);
                return (
                  <label key={option.url} className="flex min-w-0 items-center gap-2 text-xs">
                    <input
                      type="radio"
                      name={`clone-url-${view.projectId}`}
                      value={option.url}
                      checked={url === option.url}
                      onChange={() => setUrl(option.url)}
                      className="accent-primary"
                    />
                    <span className="min-w-0 font-mono break-all">{option.url}</span>
                    {note ? (
                      <span
                        className={cn(
                          "shrink-0 text-[11px]",
                          option.pushes ? "text-success-foreground" : "text-warning-foreground",
                        )}
                      >
                        {note}
                      </span>
                    ) : null}
                  </label>
                );
              })}
            </fieldset>
          </div>
        )}
        {error ? (
          <Callout tone="error">
            <p className="break-words">{asSentence(error)}</p>
          </Callout>
        ) : null}
      </DialogPanel>
      <DialogFooter>
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button
          busy={busy}
          disabled={blocked !== null || busy || (mode === "use" ? !checked?.ok : !dest.trim() || !url)}
          onClick={submit}
        >
          {mode === "use" ? (save.isPending ? "Saving…" : "Use this folder") : clone.isPending ? "Starting…" : "Clone"}
        </Button>
      </DialogFooter>
    </>
  );
}

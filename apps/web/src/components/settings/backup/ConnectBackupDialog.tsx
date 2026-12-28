import {
  agreedTo,
  BACKUPS_PATH,
  backupFailure,
  githubRepositoryOf,
  openTo,
  type Backups,
  type ConnectBackupInput,
  type DeployKey,
  type DeployKeyCheck,
} from "@repo/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { CheckIcon, CopyIcon, ExternalLinkIcon } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Dialog, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Spinner } from "~/components/ui/spinner";
import { toastManager } from "~/components/ui/toast";
import { useCopy } from "~/hooks/useCopy";
import { api } from "~/lib/api";
import { backedUpBoardsQuery, forgetRepository } from "~/state/backups";
import { queryKeys } from "~/state/queries";
import { goneBoards, keyProblem, NEW_REPOSITORY_URL, OPEN_REPOSITORY, type Verdict } from "./backups.logic";

const post = <T,>(path: string, body: unknown) => api<T>(`${BACKUPS_PATH}/${path}`, { method: "POST", body });

/**
 * Connects Cortex to a GitHub repository of its owner's: which repository, then the deploy key to paste into it, which is
 * checked and backed up with at once. `replacing` names the repository connected now, which only gets a new key. Mount it
 * only while open, so each opening starts over; a key already made is offered again.
 */
export function ConnectBackupDialog({
  replacing,
  onFound,
  onClose,
}: {
  replacing: string | null;
  /** Connected, and the repository has boards that aren't on Cortex. */
  onFound: () => void;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const id = useId();
  const [address, setAddress] = useState("");
  const [check, setCheck] = useState<DeployKeyCheck | null>(null);
  /** The key is in use, whether its first backup worked or not: there is none left to check. */
  const [connected, setConnected] = useState(false);

  const makeKey = useMutation({ mutationFn: (repository: string) => post<DeployKey>("key", { repository }) });
  const key = makeKey.data;
  const connect = useMutation({
    mutationFn: async (agreed: ConnectBackupInput) => {
      if (!connected) {
        const checked = await post<DeployKeyCheck>("check", {});
        setCheck(checked);
        // One that may not be private gets nothing before its owner has said so. Cortex holds it to that too.
        if (keyProblem(checked) || !agreedTo(agreed.evenIf, checked.public)) return null;
      }
      const backups = await (connected ? post<Backups>("run", {}) : post<Backups>("connect", agreed));
      setConnected(true);
      queryClient.setQueryData(queryKeys.backups, backups);
      forgetRepository(queryClient);
      // The next run tries again by itself, but whoever set it up is still here to put it right.
      const { lastError } = backups.status;
      if (lastError) throw new Error(`${backupFailure(lastError)} It is connected, and is tried again every hour.`);
      if (replacing) return { found: 0 };
      // Not worth failing over: they are under Restore too.
      const boards = await queryClient.fetchQuery(backedUpBoardsQuery).catch(() => []);
      return { found: goneBoards(boards).length };
    },
    onSuccess: (done) => {
      if (!done) return;
      if (done.found > 0) return onFound();
      toastManager.add({
        type: "success",
        title: `Backed up to ${key?.repository}`,
        ...(replacing ? { description: "The old key isn't used any more: delete it on GitHub." } : {}),
      });
      onClose();
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.backups });
      void queryClient.invalidateQueries({ queryKey: queryKeys.setup });
    },
  });

  const { mutate: startKey } = makeKey;
  const started = useRef(false);
  useEffect(() => {
    // Once, also when React runs effects twice: the second key would be the same one anyway.
    if (!replacing || started.current) return;
    started.current = true;
    startKey(replacing);
  }, [replacing, startKey]);

  const busy = connect.isPending;
  const problem = check && keyProblem(check);
  /** All that is left is its owner's word that a repository is meant that is public, or may be. */
  const warnOf = check && !problem ? openTo(check.public) : null;

  let step: ReactNode;
  if (!key && !replacing) {
    step = (
      <form
        className="contents"
        onSubmit={(event) => {
          event.preventDefault();
          makeKey.mutate(address.trim());
        }}
      >
        <DialogPanel className="flex flex-col gap-3 text-sm">
          <p className="text-muted-foreground">
            Every board is saved to a private repository of yours, every hour. Make a new one, or use one that already
            has backups.
          </p>
          <Button
            className="self-start"
            size="sm"
            variant="outline"
            render={
              <a href={NEW_REPOSITORY_URL} target="_blank" rel="noreferrer" aria-label="New repository on GitHub" />
            }
          >
            New repository on GitHub
            <ExternalLinkIcon />
          </Button>
          <div className="flex flex-col gap-1.5">
            <label htmlFor={`${id}-repository`} className="font-medium">
              Repository
            </label>
            <Input
              id={`${id}-repository`}
              autoFocus
              placeholder="https://github.com/you/board-backup"
              value={address}
              onChange={(e) => setAddress(e.currentTarget.value)}
            />
          </div>
          {address.trim() && !githubRepositoryOf(address) ? (
            <p className="text-xs text-muted-foreground">Paste the address of a repository on GitHub.</p>
          ) : null}
          {makeKey.error ? <Problem tone="error" message={makeKey.error.message} /> : null}
        </DialogPanel>
        <DialogFooter>
          <Button size="sm" variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button size="sm" type="submit" disabled={!githubRepositoryOf(address) || makeKey.isPending}>
            {makeKey.isPending ? "Making a key…" : "Next"}
          </Button>
        </DialogFooter>
      </form>
    );
  } else if (!key) {
    step = (
      <DialogPanel>
        {makeKey.error ? <Problem tone="error" message={makeKey.error.message} /> : <Spinner />}
      </DialogPanel>
    );
  } else {
    step = (
      <>
        <DialogPanel className="flex flex-col gap-4 text-sm">
          <p className="break-words text-muted-foreground">
            Cortex signs in to <span className="font-mono text-foreground">{key.repository}</span> with a key of its
            own, which opens nothing else. Add it to the repository once.
          </p>
          <ol className="flex flex-col gap-4">
            <Instruction number={1} title="Copy the key">
              <PublicKey text={key.publicKey} />
            </Instruction>
            <Instruction number={2} title="Add it under the repository's deploy keys">
              <Button
                className="self-start"
                size="sm"
                variant="outline"
                render={
                  <a
                    href={`${key.keysUrl}/new`}
                    target="_blank"
                    rel="noreferrer"
                    aria-label="Add a deploy key on GitHub"
                  />
                }
              >
                Add a deploy key on GitHub
                <ExternalLinkIcon />
              </Button>
            </Instruction>
            <Instruction number={3} title="Tick Allow write access before you save it">
              <p className="text-muted-foreground">Without it Cortex can read the repository but not back up.</p>
            </Instruction>
          </ol>
          {busy ? null : connect.error ? (
            <Problem tone="error" message={connect.error.message} />
          ) : problem ? (
            <Problem {...problem} />
          ) : warnOf ? (
            <Problem tone="warning" message={OPEN_REPOSITORY[warnOf]} />
          ) : null}
        </DialogPanel>
        <DialogFooter>
          {replacing || connected ? (
            <Button size="sm" variant="outline" disabled={busy} onClick={onClose}>
              {connected ? "Close" : "Cancel"}
            </Button>
          ) : (
            <Button
              size="sm"
              variant="outline"
              // The answer would be for the repository chosen next.
              disabled={busy}
              onClick={() => {
                makeKey.reset();
                connect.reset();
                setCheck(null);
              }}
            >
              Back
            </Button>
          )}
          <Button
            size="sm"
            disabled={busy}
            onClick={() => connect.mutate({ publicKey: key.publicKey, evenIf: warnOf })}
          >
            {busy ? "Backing up…" : warnOf ? "Back up anyway" : problem || connect.error ? "Try again" : "Back up now"}
          </Button>
        </DialogFooter>
      </>
    );
  }

  return (
    // It stays open while it backs up: closed, it would lose the answer.
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{replacing ? "Replace the key" : "Back up to GitHub"}</DialogTitle>
        </DialogHeader>
        {step}
      </DialogPopup>
    </Dialog>
  );
}

function Instruction({ number, title, children }: { number: number; title: string; children: ReactNode }) {
  return (
    <li className="flex gap-3">
      <span
        aria-hidden
        className="flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-xs text-muted-foreground"
      >
        {number}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <span className="font-medium">{title}</span>
        {children}
      </div>
    </li>
  );
}

/** The public key in full, so it can be copied by hand where the browser won't. */
function PublicKey({ text }: { text: string }) {
  const { copied, copy } = useCopy("key");
  return (
    <div className="flex flex-col gap-2 sm:flex-row sm:items-start">
      <code className="min-w-0 flex-1 select-all break-all rounded-lg border border-border/60 bg-muted/40 px-2.5 py-1.5 font-mono text-xs">
        {text}
      </code>
      <Button className="self-start" size="sm" variant="outline" onClick={() => void copy(text)}>
        {copied ? <CheckIcon /> : <CopyIcon />}
        {copied ? "Copied" : "Copy"}
      </Button>
    </div>
  );
}

function Problem({ tone, message }: Verdict) {
  return (
    <Alert variant={tone}>
      <AlertDescription className="break-words">{message}</AlertDescription>
    </Alert>
  );
}

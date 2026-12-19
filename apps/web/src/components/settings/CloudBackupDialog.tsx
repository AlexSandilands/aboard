import {
  CLOUD_BACKUPS_PATH,
  githubRepositoryOf,
  MachineName,
  type BackupStatus,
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
import { useCopy } from "~/hooks/useCopy";
import { api } from "~/lib/api";
import { queryKeys } from "~/state/queries";
import type { RemoteVerdict } from "./cloudBackup.logic";
import { connectOutcome, folderVerdict, keyVerdict, NEW_REPOSITORY_URL, PUBLIC_REPOSITORY } from "./cloudBackup.logic";

const post = <T,>(path: string, body: unknown) => api<T>(`${CLOUD_BACKUPS_PATH}/${path}`, { method: "POST", body });

/**
 * Connects the server to a GitHub repository of its owner's: which repository, then the deploy key to paste
 * into it, then the first backup and how it went. `replacing` names the repository connected now, which only gets a new
 * key. Mount it only while open, so each opening starts over; a key already made is offered again.
 */
export function CloudBackupDialog({
  replacing,
  suggested = null,
  onClose,
}: {
  replacing: string | null;
  /** The repository another board of this server is backed up to, offered for this one. */
  suggested?: string | null;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const id = useId();
  const [address, setAddress] = useState(replacing ?? (suggested ? `https://github.com/${suggested}` : ""));
  const [check, setCheck] = useState<DeployKeyCheck | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [folder, setFolder] = useState("");
  const [outcome, setOutcome] = useState<RemoteVerdict | null>(null);

  const makeKey = useMutation({
    mutationFn: (repository: string) => post<DeployKey>("key", { repository }),
    onSuccess: (key) => setFolder(key.machineName),
  });
  const checkKey = useMutation({
    mutationFn: () => post<DeployKeyCheck>("check", {}),
    onSuccess: setCheck,
  });
  const connect = useMutation({
    mutationFn: (machineName: string) => post<BackupStatus>("connect", { machineName }),
    onSuccess: (status) => {
      queryClient.setQueryData(queryKeys.backupStatus, status);
      setOutcome(connectOutcome(status, makeKey.data?.repository ?? "GitHub"));
    },
    onSettled: () => {
      for (const queryKey of [queryKeys.cloudBackups, queryKeys.settings]) {
        void queryClient.invalidateQueries({ queryKey });
      }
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

  const key = makeKey.data;
  const verdict = check ? keyVerdict(check) : null;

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
            The board is backed up as files to a private repository of yours. Make a new one, or use the one another
            board backs up to: each has its own folder.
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
          {makeKey.error ? <Verdict tone="error" message={makeKey.error.message} /> : null}
        </DialogPanel>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" disabled={!githubRepositoryOf(address) || makeKey.isPending}>
            {makeKey.isPending ? "Making a key…" : "Next"}
          </Button>
        </DialogFooter>
      </form>
    );
  } else if (!key) {
    step = (
      <DialogPanel>
        {makeKey.error ? <Verdict tone="error" message={makeKey.error.message} /> : <Spinner />}
      </DialogPanel>
    );
  } else if (connecting && check) {
    const name = folder.trim();
    const named = folderVerdict(check, name);
    const problem = name ? MachineName.safeParse(name).error?.issues[0]?.message : undefined;
    step = (
      <>
        <DialogPanel className="flex flex-col gap-3 text-sm">
          <p className="break-words text-muted-foreground">
            The board is written to <span className="font-mono text-foreground">{key.repository}</span> now, and from
            then on whenever it has changed.
          </p>
          <div className="flex flex-col gap-1.5">
            <label htmlFor={`${id}-folder`} className="font-medium">
              Folder in the repository
            </label>
            <Input
              id={`${id}-folder`}
              disabled={connect.isPending || outcome?.ok}
              value={folder}
              onChange={(e) => setFolder(e.currentTarget.value)}
            />
          </div>
          {problem ? <p className="text-xs text-destructive-foreground">{problem}</p> : null}
          {!problem && named.message ? (
            named.ok ? (
              <p className="text-xs text-muted-foreground">{named.message}</p>
            ) : (
              <Verdict tone={named.tone} message={named.message} />
            )
          ) : null}
          {check.public ? <Verdict tone="warning" message={PUBLIC_REPOSITORY} /> : null}
          {connect.error ? <Verdict tone="error" message={connect.error.message} /> : null}
          {outcome ? <Verdict tone={outcome.tone} message={outcome.message} /> : null}
          {outcome?.ok && replacing ? (
            <p className="text-muted-foreground">The old key isn't used any more: delete it on GitHub.</p>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          {outcome ? (
            // Connected either way: the backup is tried again by itself, and Settings shows how it went.
            <Button onClick={onClose}>{outcome.ok ? "Done" : "Close"}</Button>
          ) : (
            <>
              <Button variant="ghost" disabled={connect.isPending} onClick={() => setConnecting(false)}>
                Back
              </Button>
              <Button
                disabled={!named.ok || Boolean(problem) || connect.isPending}
                onClick={() => connect.mutate(name)}
              >
                {connect.isPending ? "Backing up…" : "Back up now"}
              </Button>
            </>
          )}
        </DialogFooter>
      </>
    );
  } else {
    step = (
      <>
        <DialogPanel className="flex flex-col gap-4 text-sm">
          <p className="break-words text-muted-foreground">
            The server signs in to <span className="font-mono text-foreground">{key.repository}</span> with a key of its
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
              <p className="text-muted-foreground">Without it the server can read the repository but not back up.</p>
            </Instruction>
          </ol>
          {check?.public && !verdict?.ok ? <Verdict tone="warning" message={PUBLIC_REPOSITORY} /> : null}
          {verdict ? <Verdict tone={verdict.tone} message={verdict.message} /> : null}
          {checkKey.error ? <Verdict tone="error" message={checkKey.error.message} /> : null}
        </DialogPanel>
        <DialogFooter>
          {replacing ? (
            <Button variant="ghost" onClick={onClose}>
              Cancel
            </Button>
          ) : (
            <Button
              variant="ghost"
              // The answer would be shown for the repository chosen next.
              disabled={checkKey.isPending}
              onClick={() => {
                makeKey.reset();
                checkKey.reset();
                setCheck(null);
              }}
            >
              Back
            </Button>
          )}
          {verdict?.ok ? (
            <Button onClick={() => setConnecting(true)}>Next</Button>
          ) : (
            <Button disabled={checkKey.isPending} onClick={() => checkKey.mutate()}>
              {checkKey.isPending ? "Checking…" : check ? "Check again" : "Check the key"}
            </Button>
          )}
        </DialogFooter>
      </>
    );
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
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

export function Verdict({ tone, message }: { tone: RemoteVerdict["tone"]; message: string }) {
  return (
    <Alert variant={tone}>
      <AlertDescription className="break-words">{message}</AlertDescription>
    </Alert>
  );
}

// The parts of connecting an agent app that Settings › Providers and the setup guide share: getting one, and what
// connecting it writes.
import { type ProviderId, PROVIDERS } from "@repo/contracts";
import { ExternalLinkIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { useSkillLibrary } from "~/state/skills";
import { plural } from "../fleet/fleet.logic";
import { type Added, lackingWords, machineWords, nothingElse } from "./connectAgents.logic";
import { type Standings, useLookAgain } from "./useStandings";

/** An app's download page, then a look for it once the user is back. */
export function GetIt({ id, machines }: { id: ProviderId; machines: Standings["machines"] }) {
  const [pressed, setPressed] = useState(false);
  const { busy, possible, look } = useLookAgain(machines);
  const { label, page } = PROVIDERS[id];
  return pressed ? (
    <Button
      size="sm"
      variant="outline"
      busy={busy}
      disabled={!possible}
      aria-label={`Look for ${label} again`}
      onClick={look}
    >
      Look again
    </Button>
  ) : (
    <Button
      size="sm"
      variant="outline"
      render={<a href={page} target="_blank" rel="noreferrer" aria-label={`Get ${label}`} />}
      onClick={() => setPressed(true)}
    >
      Get it
      <ExternalLinkIcon />
    </Button>
  );
}

/** Everything connecting writes, by app, and by machine where there are several. */
export function WhatConnectingAdds({ adds, standings }: { adds: readonly Added[]; standings: Standings }) {
  const skills = useSkillLibrary().data?.filter((skill) => skill.on).length;
  const { here } = standings;
  const several = standings.machines.length > 1;
  return (
    <div className="space-y-2 text-xs text-muted-foreground">
      <ul className="space-y-2.5">
        {adds.map((a) => (
          <li key={`${a.id}|${a.machines.map((m) => m.id).join()}`} className="space-y-1">
            {several ? (
              <span className="block font-medium text-foreground/80">
                {PROVIDERS[a.id].label} on {machineWords(a.machines, here)}
                {lackingWords(a)}
              </span>
            ) : null}
            <span className="grid gap-x-4 gap-y-1 sm:grid-cols-2">
              {a.address ? (
                <Written path={a.address.path} unknown={`In ${PROVIDERS[a.id].label}'s MCP servers:`}>
                  the board's address
                </Written>
              ) : null}
              {a.skills ? (
                <Written path={a.skills.path} unknown={`In ${PROVIDERS[a.id].label}'s skills:`}>
                  {skills === undefined ? "skills for using it" : `${plural(skills, "skill")} for using it`}
                </Written>
              ) : null}
            </span>
          </li>
        ))}
      </ul>
      <p>
        {nothingElse(adds, here)} A machine you add later gets the same. Switch an agent off in Settings to take both
        out again.
      </p>
    </div>
  );
}

const Written = ({ path, unknown, children }: { path: string | null; unknown: string; children: ReactNode }) => (
  <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
    {path === null ? (
      <span className="text-foreground/90">{unknown}</span>
    ) : (
      <code className="min-w-0 font-mono break-all text-foreground/90">{path}</code>
    )}
    <span>{children}</span>
  </span>
);

/** Asks before an agent app is switched on, as that writes to its own files, and its skills on machines without it too. */
export function ConnectProviderDialog({
  id,
  adds,
  standings,
  onConnect,
  onClose,
}: {
  id: ProviderId;
  adds: readonly Added[];
  standings: Standings;
  onConnect: () => void;
  onClose: () => void;
}) {
  const { label } = PROVIDERS[id];
  const having = adds.filter((a) => a.has === true).flatMap((a) => a.machines);
  const none = having.length === 0;
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogPopup className="max-w-xl" showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>Connect {label}?</DialogTitle>
          <DialogDescription>
            {none
              ? `${adds.length === 0 ? "Every machine you add gets the board's skills for it." : "No machine says that it has it, so only the board's skills for it are added now."} Once one has it, the board adds its address to ${label}'s MCP servers there, and it can read and update your tasks.`
              : `It can then read and update your tasks, on ${machineWords(having, standings.here)}.`}
          </DialogDescription>
        </DialogHeader>
        {adds.length === 0 ? null : (
          <DialogPanel>
            <h3 className="mb-2 text-xs font-medium text-foreground/80">What connecting adds</h3>
            <WhatConnectingAdds adds={adds} standings={standings} />
          </DialogPanel>
        )}
        <DialogFooter>
          <DialogClose render={<Button variant="ghost" />}>Cancel</DialogClose>
          <Button
            onClick={() => {
              onConnect();
              onClose();
            }}
          >
            {none ? "Switch on" : "Connect"}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

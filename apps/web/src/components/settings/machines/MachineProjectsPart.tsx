import type { Machine, MachineProjectChecks, MachineProjectView, ReadinessRow } from "@repo/contracts";
import { ChevronRightIcon } from "lucide-react";
import { useState } from "react";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { useDismissMachineClone, useMachineProjects } from "~/state/machines";
import { cn } from "~/lib/utils";
import { checksBadge, rowWords } from "../projectChecklist.logic";
import { CHECKOUT_BADGES, asSentence, checkoutLine } from "./machines.logic";
import { CheckRow } from "./ReadinessPart";
import { CheckoutT3Line } from "./CheckoutT3Line";
import { Callout, Hint, Part } from "./parts";
import { SetUpCheckoutDialog } from "./SetUpCheckoutDialog";

/** Whether the board can talk to the machine now, which setting a folder up needs. */
const reachable = (machine: Machine) => machine.connection === "connected";

/**
 * The project's checks there (#228): how many pass in a badge, and every check behind Show checks. What fails is also
 * in Ready for's Needs you, with its fix, so the rows here only say how each stands.
 */
function ProjectChecks({ checks, machine }: { checks: MachineProjectChecks; machine: Machine }) {
  const [open, setOpen] = useState(false);
  const rows = checks.rows.map((row): ReadinessRow => ({
    id: `check:${row.id}`,
    group: "cli",
    name: row.label,
    state: row.state,
    words: rowWords(row),
    detail: row.state === "ok" ? null : row.detail,
    fix: null,
    fixId: null,
  }));
  return (
    <div className="flex flex-col gap-1.5">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="inline-flex w-fit cursor-pointer items-center gap-0.5 rounded-sm text-xs text-info-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
      >
        <ChevronRightIcon aria-hidden className={cn("size-3.5 transition-transform", open && "rotate-90")} />
        {open ? "Hide checks" : "Show checks"}
      </button>
      {open ? (
        <>
          <ul className="grid gap-y-1.5 pl-1">
            {rows.map((row) => (
              <CheckRow key={row.id} row={row} machine={machine} fixes={undefined} />
            ))}
          </ul>
          {checks.error ? <Hint>{checks.error}</Hint> : null}
        </>
      ) : null}
    </div>
  );
}

/** One project's checkout on the machine: its folder or state, and the one thing to do about it. */
export function CheckoutRow({
  machine,
  view,
  onSetUp,
  showTitle = true,
}: {
  machine: Machine;
  view: MachineProjectView;
  onSetUp: () => void;
  /** Off where the row is already the project's (its settings page). */
  showTitle?: boolean;
}) {
  const dismiss = useDismissMachineClone();
  const line = checkoutLine(view, machine.name);
  const badge = CHECKOUT_BADGES[view.clone?.state === "running" ? "unknown" : view.state];
  const clone = view.clone;
  return (
    <li className="flex min-w-0 flex-col gap-2 py-1.5">
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-x-3 gap-y-1.5">
        {/* Wide enough for a folder's path: on a phone the button goes under it rather than squeezing it. */}
        <div className="min-w-0 flex-1 basis-60">
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            {showTitle ? <span className="font-medium">{view.title}</span> : null}
            {clone?.state === "running" ? (
              <Badge variant="info">
                <Spinner className="size-3" /> Cloning
              </Badge>
            ) : (
              <Badge variant={badge.tone}>{badge.label}</Badge>
            )}
            {view.checks && view.state === "ready" ? (
              <Badge variant={checksBadge(view.checks).tone}>{checksBadge(view.checks).label}</Badge>
            ) : null}
          </span>
          {line.text ? (
            <p
              className={
                view.state === "ready" && clone?.state !== "running"
                  ? "font-mono text-xs break-all text-foreground/80"
                  : "text-xs break-words text-muted-foreground"
              }
            >
              {clone?.state === "running" ? `${clone.path}: ${line.text}` : line.text}
            </p>
          ) : null}
          <CheckoutT3Line machine={machine} view={view} />
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {clone?.state === "running" ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={dismiss.isPending}
              onClick={() => dismiss.mutate({ machineId: machine.id, projectId: view.projectId })}
            >
              Cancel
            </Button>
          ) : line.action ? (
            <Button
              size="xs"
              variant={view.state === "ready" ? "ghost" : view.state === "missing" ? "outline" : "default"}
              disabled={!reachable(machine)}
              onClick={onSetUp}
            >
              {line.action}
            </Button>
          ) : null}
        </div>
      </div>
      {view.checks && view.state === "ready" && view.checks.rows.length > 0 ? (
        <ProjectChecks checks={view.checks} machine={machine} />
      ) : null}
      {clone?.state === "failed" ? (
        <Callout tone="error">
          <p className="break-words">{asSentence(clone.error ?? "The clone failed")}</p>
          <div className="flex flex-wrap gap-2">
            <Button size="xs" variant="outline" disabled={!reachable(machine)} onClick={onSetUp}>
              Try again…
            </Button>
            <Button
              size="xs"
              variant="ghost"
              disabled={dismiss.isPending}
              onClick={() => dismiss.mutate({ machineId: machine.id, projectId: view.projectId })}
            >
              Dismiss
            </Button>
          </div>
        </Callout>
      ) : null}
    </li>
  );
}

/**
 * An open machine's Projects part (docs/features/remote-machines.md#projects-on-a-machine): each of the board's
 * projects with a repository, the folder chosen for it there, and Set up. A board's own runner and an older runner
 * say why there is nothing to set.
 */
export function MachineProjectsPart({ machine }: { machine: Machine }) {
  const projects = useMachineProjects(machine.id);
  const [setting, setSetting] = useState<string | null>(null);
  const data = projects.data;
  const open = data?.projects.find((p) => p.projectId === setting) ?? null;
  return (
    <Part title={`Projects on ${machine.name}`}>
      {!data ? (
        <Hint>{projects.error ? projects.error.message : "Loading projects…"}</Hint>
      ) : data.blocked ? (
        <Hint>{asSentence(data.blocked)}</Hint>
      ) : data.projects.length === 0 ? (
        <Hint>No project on this board has a repository yet, so there is nothing to set up here.</Hint>
      ) : (
        <>
          <ul className="flex flex-col divide-y divide-border/40">
            {data.projects.map((view) => (
              <CheckoutRow
                key={view.projectId}
                machine={machine}
                view={view}
                onSetUp={() => setSetting(view.projectId)}
              />
            ))}
          </ul>
          <Hint>
            {reachable(machine)
              ? `Agents on ${machine.name} work in worktrees made from each project's folder. Projects with no repository need none.`
              : `Folders can be set once ${machine.name} is connected.`}
          </Hint>
        </>
      )}
      {open ? <SetUpCheckoutDialog machine={machine} view={open} onClose={() => setSetting(null)} /> : null}
    </Part>
  );
}

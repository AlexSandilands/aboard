// How a machine is, and only what needs the user: each problem once, with its fix (docs/features/fleet.md#ready-for).
import { BRAND, machineReadiness, type Machine, type MachineFixProgress, type ProviderId } from "@repo/contracts";
import { CheckIcon, ChevronRightIcon, CircleHelpIcon, TriangleAlertIcon } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { formatRelativeTimeLabel } from "~/lib/timestampFormat";
import { cn } from "~/lib/utils";
import { useReadOnly } from "~/state/connection";
import {
  useBoardAccess,
  useCheckMachine,
  useCheckMachineReadiness,
  useDismissMachineFix,
  useFleet,
  useMachineFixes,
  useMachineProjects,
  useRequestMachineUpdate,
  useRunMachineProjectChecks,
  useStartMachineFix,
} from "~/state/fleet";
import { useHasRepositories, useSettingsSelect } from "~/state/queries";
import { DetailSection } from "../agents/SplitCard";
import { fixFor, fixStatus } from "../fleet/fixes.logic";
import { t3Line } from "../fleet/fleet.logic";
import { mayReplace, ReplaceMachineCallout } from "../fleet/ReplaceMachine";
import { boardAccessRowId } from "../providers.logic";
import { countFailingChecks } from "../projects/projectChecklist.logic";
import { useOpenSettings } from "../shell/settingsNavigation";
import { CommandSnippet, SettingsRow } from "../shell/settingsLayout";
import { STATUS_DOT } from "./look";
import {
  machineProblems,
  type MachineProblem,
  passedChecks,
  problemFix,
  reinstalledOf,
  standing,
  statusSummary,
  threadsLine,
  updateRow,
} from "./machines.logic";
import { anyProviderOn } from "./useCortex";

const NO_FIXES: readonly MachineFixProgress[] = [];
const NO_MACHINES: readonly Machine[] = [];

export function MachineStatus({
  machine,
  providersInUse,
  onAdd,
  onConnectT3,
}: {
  machine: Machine;
  providersInUse: readonly ProviderId[] | undefined;
  /** Null while machines can't be added. */
  onAdd: (() => void) | null;
  onConnectT3: () => void;
}) {
  const [open, setOpen] = useState(false);
  const readOnly = useReadOnly();
  const openSettings = useOpenSettings();
  const reach = useCheckMachine();
  const check = useCheckMachineReadiness();
  const checkProjects = useRunMachineProjectChecks();
  const update = useRequestMachineUpdate();
  const hasProjects = useHasRepositories();
  const failingChecks = countFailingChecks(useMachineProjects(machine.id).data?.projects ?? []);
  const providersOn = useSettingsSelect(anyProviderOn) ?? true;
  const connected = machine.connection === "connected";
  const fixes = useMachineFixes(machine.id, connected && machine.fixes !== null).data?.fixes ?? NO_FIXES;
  // Opened: check its status again, so the card isn't up to five minutes behind.
  useEffect(() => {
    if (connected && !readOnly) check.mutate(machine.id);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- once per opening, not on every mutation state change
  }, [connected, machine.id]);

  const access = useBoardAccess().data?.find((a) => a.machineId === machine.id);
  const view = machineReadiness(machine, providersInUse);
  const problems = machineProblems(machine, view, hasProjects);
  const threads = connected ? threadsLine(access?.threadsBlocked, problems) : null;
  const { title, line, action } = statusSummary(machine, problems, {
    version: BRAND.version,
    lastSeen: machine.lastSeenAt ? formatRelativeTimeLabel(machine.lastSeenAt) : null,
    providersInUse,
    hasProjects,
    providersOn,
    threadsBlocked: threads !== null,
    failingChecks,
  });
  const { state } = standing(machine, problems);
  // The first agent there that lacks the board, at this machine's row of its board access.
  const lacking = access?.providers.find((p) => p.attention.includes("board"))?.provider;
  const accessTarget = lacking ? boardAccessRowId(lacking, machine.id) : "providers";
  const passed = passedChecks(view);
  const busy = action === "none" && (title.endsWith("…") || state === "connecting");
  const version = updateRow(machine, BRAND.version, problems);
  const startUpdate = (now: boolean) => update.mutate({ id: machine.id, now });
  const buttons: Record<typeof action, ReactNode> = {
    try: (
      <Button
        size="sm"
        variant="outline"
        busy={reach.isPending}
        disabled={readOnly}
        onClick={() => reach.mutate(machine.id)}
      >
        {reach.isPending ? "Trying…" : "Try now"}
      </Button>
    ),
    update: (
      <Button size="sm" busy={update.isPending} disabled={readOnly} onClick={() => startUpdate(false)}>
        Update
      </Button>
    ),
    add: (
      <Button size="sm" disabled={!onAdd} onClick={() => onAdd?.()}>
        Add it again…
      </Button>
    ),
    checks: (
      <>
        {passed.length > 0 ? (
          <Button size="sm" variant="ghost-muted" aria-expanded={open} onClick={() => setOpen(!open)}>
            <ChevronRightIcon
              aria-hidden
              className={cn("transition-transform motion-reduce:transition-none", open && "rotate-90")}
            />
            {problems.length === 0 ? "All checks" : `${passed.filter((c) => c.known).length} passed`}
          </Button>
        ) : null}
        <Button
          size="sm"
          variant="outline"
          busy={check.isPending}
          disabled={readOnly}
          onClick={() => {
            check.mutate(machine.id);
            checkProjects.mutate(machine.id);
          }}
        >
          {check.isPending ? "Checking…" : "Check now"}
        </Button>
      </>
    ),
    none: null,
  };
  return (
    <DetailSection title="Status">
      <SettingsRow
        title={
          <span role="status" className="flex items-center gap-2">
            {busy ? (
              <Spinner size="xs" />
            ) : (
              <span aria-hidden className={cn("size-2 shrink-0 rounded-full", STATUS_DOT[state])} />
            )}
            {title}
          </span>
        }
        description={line}
        control={buttons[action]}
      />
      {version ? (
        <SettingsRow
          title={
            version.state === "failed" ? (
              <Wrong>{version.title}</Wrong>
            ) : version.state === "updating" ? (
              <span className="flex items-center gap-2">
                <Spinner size="xs" />
                {version.title}
              </span>
            ) : (
              version.title
            )
          }
          description={version.line}
          control={
            version.action ? (
              <Button
                size="sm"
                variant="outline"
                busy={update.isPending}
                disabled={readOnly}
                onClick={() => startUpdate(version.action!.now)}
              >
                {version.action.label}
              </Button>
            ) : null
          }
        />
      ) : null}
      {problems.map((problem) => (
        <Problem key={problem.id} problem={problem} machine={machine} fixes={fixes} onConnectT3={onConnectT3} />
      ))}
      {threads ? (
        <SettingsRow
          title={<Wrong>{threads.title}</Wrong>}
          description={threads.line}
          control={
            threads.fix === "providers" ? (
              <Button size="sm" variant="outline" onClick={() => openSettings(accessTarget)}>
                Connect its agents
              </Button>
            ) : t3Line(machine).connect ? (
              <Button size="sm" variant="outline" disabled={readOnly} onClick={onConnectT3}>
                Connect…
              </Button>
            ) : null
          }
        />
      ) : null}
      <Reinstalled machine={machine} />
      {action === "checks" && open && passed.length > 0 ? (
        <ul className="m-0 grid list-none gap-x-8 gap-y-2 px-3 py-3 @min-[36rem]/detail:grid-cols-2 sm:px-4">
          {passed.map((c) => (
            <li key={c.id} className="flex items-center gap-2 text-xs">
              {c.known ? (
                <CheckIcon aria-hidden className="size-3.5 shrink-0 text-success-foreground" />
              ) : (
                <CircleHelpIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              )}
              <span className="text-foreground/90">{c.name}</span>
              <span className="ms-auto text-end text-muted-foreground">{c.words}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </DetailSection>
  );
}

const Wrong = ({ children }: { children: ReactNode }) => (
  <span className="flex items-center gap-2">
    <TriangleAlertIcon aria-hidden className="size-3.5 shrink-0 text-warning-foreground" />
    {children}
  </span>
);

/** One thing to fix, with its fix: a button where the board can do it, else the command or where it is set right. */
function Problem({
  problem,
  machine,
  fixes,
  onConnectT3,
}: {
  problem: MachineProblem;
  machine: Machine;
  fixes: readonly MachineFixProgress[];
  onConnectT3: () => void;
}) {
  const openSettings = useOpenSettings();
  const readOnly = useReadOnly();
  const start = useStartMachineFix();
  const dismiss = useDismissMachineFix();
  const fix = problemFix(problem, machine, fixes);
  const progress = problem.row ? fixFor(problem.row, fixes) : null;
  const running = progress?.state === "running";
  const failed = progress?.state === "failed" ? progress : null;
  const run = (mode: "command" | "agent") => {
    const id = problem.row?.fixId;
    if (id) start.mutate({ machineId: machine.id, fix: id, mode });
  };
  const askAgent = (
    <Button
      size="sm"
      variant="outline"
      busy={start.isPending && start.variables.mode === "agent"}
      disabled={start.isPending || readOnly}
      onClick={() => run("agent")}
    >
      Let Claude Code try
    </Button>
  );
  const control = running ? (
    <>
      <span role="status" className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Spinner size="xs" />
        {fixStatus(progress).text}
      </span>
      <Button
        size="sm"
        variant="ghost-muted"
        busy={dismiss.isPending}
        disabled={readOnly}
        onClick={() => dismiss.mutate({ machineId: machine.id, fix: progress.fix })}
      >
        Stop
      </Button>
    </>
  ) : fix.kind === "run" ? (
    <Button size="sm" variant="outline" busy={start.isPending} disabled={readOnly} onClick={() => run(fix.mode)}>
      {fix.label}
    </Button>
  ) : fix.kind === "connect-t3" ? (
    <Button size="sm" variant="outline" disabled={readOnly} onClick={onConnectT3}>
      Connect…
    </Button>
  ) : fix.kind === "set-up-projects" ? (
    <Button size="sm" variant="outline" onClick={() => openSettings("projects")}>
      Set up projects
    </Button>
  ) : fix.kind === "command" ? (
    <div className="flex w-full min-w-0 flex-col items-stretch gap-2 @min-[32rem]/settings-row:w-60">
      <CommandSnippet command={fix.command} />
      {fix.agent ? <div className="flex justify-end">{askAgent}</div> : null}
    </div>
  ) : null;
  return (
    <SettingsRow
      title={<Wrong>{problem.title}</Wrong>}
      description={
        fix.kind === "wait"
          ? fix.why
          : fix.kind === "command" && !running
            ? `${problem.line} ${fix.lead}`
            : problem.line
      }
      status={
        failed ? (
          <span className="block space-y-1.5">
            <span className="block break-words text-destructive-foreground">{fixStatus(failed).text}</span>
            {failed.output ? (
              <pre className="m-0 max-h-40 max-w-full overflow-auto rounded-md bg-muted/60 px-2 py-1.5 font-mono text-2xs break-words whitespace-pre-wrap">
                {failed.output}
              </pre>
            ) : null}
          </span>
        ) : null
      }
      control={control}
    />
  );
}

/** A machine that may be a new install of one that is gone: taking that one's place. */
function Reinstalled({ machine }: { machine: Machine }) {
  const [asking, setAsking] = useState(false);
  const readOnly = useReadOnly();
  const old = reinstalledOf(machine, useFleet().data?.machines ?? NO_MACHINES);
  if (!old || !mayReplace(machine)) return null;
  return (
    <SettingsRow
      title={`Is this the old ${old.name}?`}
      description={`If it's the same computer, wiped or reinstalled, it can take the old one's name, settings and tasks${old.refusal ? `, but not yet. ${old.refusal}` : "."}`}
      control={
        old.refusal || asking ? null : (
          <Button size="sm" variant="outline" disabled={readOnly} onClick={() => setAsking(true)}>
            Replace the old one…
          </Button>
        )
      }
    >
      {asking ? (
        <div className="mt-3">
          <ReplaceMachineCallout machine={machine} onCancel={() => setAsking(false)} />
        </div>
      ) : null}
    </SettingsRow>
  );
}

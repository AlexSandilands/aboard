import {
  PROVIDERS,
  machineReadiness,
  type AppSettings,
  type Machine,
  type MachineCheckState,
  type MachineProjectView,
  type MachineFixProgress,
  type ProviderId,
  type ReadinessRow,
} from "@repo/contracts";
import { ChevronRightIcon } from "lucide-react";
import { useState } from "react";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import {
  useCheckMachineReadiness,
  useMachineFixes,
  useMachineProjects,
  useRunMachineProjectChecks,
} from "~/state/fleet";
import { useSettingsSelect } from "~/state/queries";
import { CopyButton, StatusDot } from "../settingsLayout";
import { useFixControls } from "./FixMenu";
import { SkillsLine } from "./SkillsLine";
import { needsYou } from "./fixMenu.logic";
import { groupNeeds, listWords, readinessVerdict } from "./fleet.logic";
import { projectNeeds } from "../projectChecklist.logic";

// The machine card's readiness (docs/features/fleet.md#ready-for): one verdict, then only what needs the user, each with
// the command that fixes it; every check behind "Show all checks".

type Mark = { variant: "success" | "warning" | "error" | "outline"; mark: string };

const CHECK_MARKS: Record<MachineCheckState, Mark> = {
  ok: { variant: "success", mark: "✓" },
  failing: { variant: "warning", mark: "!" },
  missing: { variant: "error", mark: "✕" },
  unknown: { variant: "outline", mark: "?" },
};

function MarkBadge({ mark }: { mark: Mark }) {
  return (
    <Badge variant={mark.variant} aria-hidden className="w-6 shrink-0 justify-center">
      {mark.mark}
    </Badge>
  );
}

/**
 * One check: its mark, name and state, why, and the command that fixes it with where to run it. Where the board can
 * fix it (`fixes` given, the row has a fix id), a Fix menu takes the command's place.
 */
export function CheckRow({
  row,
  machine,
  fixes,
  where,
}: {
  row: ReadinessRow;
  machine: Machine;
  fixes: readonly MachineFixProgress[] | undefined;
  /** Where to run the fix, when it's more than the machine ("in ~/Projects/app on engine"). */
  where?: string | undefined;
}) {
  const machineName = machine.name;
  const fix = useFixControls(machine, row, fixes);
  // A project's check is named in words ("pnpm 11"); the machine's own are commands (`tmux`, `claude`).
  const words = row.id.startsWith("project:") || row.id.startsWith("check:");
  return (
    <li className="flex min-w-0 items-start gap-2">
      <MarkBadge mark={CHECK_MARKS[row.state]} />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex min-w-0 flex-wrap items-start justify-between gap-x-3 gap-y-1">
          <div className="min-w-0">
            <span className={cn("text-xs break-words", words ? "font-medium" : "font-mono")}>{row.name}</span>{" "}
            <span className="text-xs text-muted-foreground">{row.words}</span>
            {row.detail ? <p className="text-xs break-words text-muted-foreground">{row.detail}</p> : null}
          </div>
          {fix?.control}
        </div>
        {fix?.result}
        {!fix && row.fix ? (
          <div className="mt-1 flex min-w-0 flex-wrap items-center gap-1">
            <code className="min-w-0 rounded bg-muted/60 px-1.5 py-0.5 font-mono text-xs break-all">
              {row.fix.command}
            </code>
            <CopyButton text={row.fix.command} label="Copy command" />
            <span className="text-2xs text-muted-foreground">
              {where ?? (row.fix.where === "here" ? "on this machine" : `on ${machineName}`)}
            </span>
          </div>
        ) : null}
      </div>
    </li>
  );
}

const NO_PROVIDERS: ProviderId[] = [];
const NO_PROJECTS: MachineProjectView[] = [];
const NO_FIXES: MachineFixProgress[] = [];
const activeIds = (settings: AppSettings): ProviderId[] => settings.providers.filter((p) => p.enabled).map((p) => p.id);

const providerNames = (ids: readonly ProviderId[]) => listWords(ids.map((id) => PROVIDERS[id].label));

/**
 * The machine's readiness: one verdict, what needs the user with the command that fixes it, and every check one click
 * deeper. `providersInUse` is the server's (FleetResponse).
 */
export function ReadinessPart({
  machine,
  providersInUse,
}: {
  machine: Machine;
  providersInUse: readonly ProviderId[] | undefined;
}) {
  const check = useCheckMachineReadiness();
  const runProjectChecks = useRunMachineProjectChecks();
  const [all, setAll] = useState(false);
  const canFix = machine.fixes !== null && machine.connection === "connected";
  // Undefined where the machine can't fix anything: its rows then show their commands as before.
  const fixes = useMachineFixes(machine.id, canFix).data?.fixes;
  const fixesShown = canFix ? (fixes ?? NO_FIXES) : undefined;
  const active = useSettingsSelect(activeIds) ?? NO_PROVIDERS;
  // Each project's checks there that fail join the machine's own (#228): one list of what to fix on it.
  const projectsRead = useMachineProjects(machine.id);
  const projects = projectsRead.data?.projects ?? NO_PROJECTS;
  if (machine.connection === "needs-update" || !machine.logins) {
    return (
      <p className="text-xs text-muted-foreground">
        {machine.connection === "needs-update"
          ? "Not read while the machine can't be talked to."
          : "Read once the machine is connected."}
      </p>
    );
  }
  const view = machineReadiness(machine, providersInUse, active);
  // A row fixed from here stays until its result is dismissed, so it doesn't vanish as the check passes.
  const projectRows = projectNeeds(projects);
  const missing = [...needsYou(view, fixesShown), ...projectRows];
  const folderOf = new Map(
    projectRows.map((row) => {
      const project = projects.find((p) => row.id.startsWith(`project:${p.projectId}:`));
      return [row.id, project?.path ? `in ${project.path} on ${machine.name}` : undefined] as const;
    }),
  );
  const verdict = readinessVerdict({
    view,
    needs: missing.length,
    providersOn: active.length,
    // A failed read isn't an empty list; one still on its way isn't either.
    projects: projectsRead.data ? projects : projectsRead.error ? null : [{ state: "unknown" }],
  });
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <p className="flex min-w-0 items-center gap-2 text-sm">
          <StatusDot tone={verdict.tone} label={verdict.text} />
          <span className="min-w-0">{verdict.text}</span>
        </p>
        <Button
          size="sm"
          variant="ghost"
          disabled={check.isPending}
          onClick={() => {
            check.mutate(machine.id);
            runProjectChecks.mutate(machine.id);
          }}
        >
          {check.isPending ? "Checking…" : "Check now"}
        </Button>
      </div>
      {missing.length > 0 ? (
        <ul className="grid gap-y-2">
          {missing.map((row) => (
            <CheckRow key={row.id} row={row} machine={machine} fixes={fixesShown} where={folderOf.get(row.id)} />
          ))}
        </ul>
      ) : null}
      <div>
        <button
          type="button"
          aria-expanded={all}
          onClick={() => setAll(!all)}
          className="inline-flex cursor-pointer items-center gap-0.5 rounded-sm text-xs text-info-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ChevronRightIcon aria-hidden className={cn("size-3.5 transition-transform", all && "rotate-90")} />
          {all ? "Hide the checks" : "Show all checks"}
        </button>
      </div>
      {all ? (
        <div className="flex flex-col gap-3">
          {view.groups.map((group) => (
            <div key={group.id} className="flex flex-col gap-1.5">
              <p className="text-xs font-medium">
                {group.title} <span className="font-normal text-muted-foreground">· {groupNeeds(group)}</span>
              </p>
              <ul className="grid gap-x-4 gap-y-2 sm:grid-cols-2">
                {group.rows.map((row) => (
                  <CheckRow key={row.id} row={row} machine={machine} fixes={fixesShown} />
                ))}
              </ul>
            </div>
          ))}
          {view.notChecked.length > 0 ? (
            <p className="text-xs text-muted-foreground">
              {providerNames(view.notChecked)} {view.notChecked.length === 1 ? "isn't" : "aren't"} checked: nothing that
              runs here uses {view.notChecked.length === 1 ? "it" : "them"}.
            </p>
          ) : null}
        </div>
      ) : null}
      <SkillsLine machine={machine} />
    </div>
  );
}

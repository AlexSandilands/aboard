import {
  PROVIDERS,
  storageKey,
  machineReadiness,
  type AppSettings,
  type Machine,
  type MachineCheckState,
  type MachineProjectView,
  type MachineFixProgress,
  type ProviderId,
  type ReadinessGroupState,
  type ReadinessGroupView,
  type ReadinessRow,
} from "@repo/contracts";
import { ChevronRightIcon } from "lucide-react";
import { useState, type Ref } from "react";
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
import { CopyButton } from "../settingsLayout";
import { useFixControls } from "./FixMenu";
import { Part } from "./parts";
import { SkillsLine } from "./SkillsLine";
import { needsYou } from "./fixMenu.logic";
import { connectLine, groupNeeds, listWords, showConnectSummary } from "./fleet.logic";
import { projectNeeds } from "../projectChecklist.logic";

// The machine card's "Ready for" part (docs/features/fleet.md#ready-for): a tile per kind of work the board
// starts there, then only what needs the user, each with the command that fixes it; every check behind "Show all".

type Mark = { variant: "success" | "warning" | "error" | "outline"; mark: string };

const CHECK_MARKS: Record<MachineCheckState, Mark> = {
  ok: { variant: "success", mark: "✓" },
  failing: { variant: "warning", mark: "!" },
  missing: { variant: "error", mark: "✕" },
  unknown: { variant: "outline", mark: "?" },
};

const GROUP_MARKS: Record<ReadinessGroupState, Mark> = {
  ready: CHECK_MARKS.ok,
  partial: CHECK_MARKS.failing,
  unavailable: CHECK_MARKS.missing,
  unknown: CHECK_MARKS.unknown,
};

const TILE_TONES: Record<ReadinessGroupState, string> = {
  ready: "border-border",
  partial: "border-warning/40 bg-warning/8 dark:bg-warning/12",
  unavailable: "border-destructive/40 bg-destructive/8 dark:bg-destructive/12",
  unknown: "border-border",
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

function Tile({ group }: { group: ReadinessGroupView }) {
  return (
    <div className={cn("flex min-w-0 items-start gap-2 rounded-lg border px-2.5 py-2", TILE_TONES[group.state])}>
      <MarkBadge mark={GROUP_MARKS[group.state]} />
      <div className="min-w-0">
        <p className="text-xs font-semibold">{group.title}</p>
        <p className="text-xs break-words text-muted-foreground">{groupNeeds(group)}</p>
      </div>
    </div>
  );
}

const NO_PROVIDERS: ProviderId[] = [];
const NO_PROJECTS: MachineProjectView[] = [];
const NO_FIXES: MachineFixProgress[] = [];
const activeIds = (settings: AppSettings): ProviderId[] => settings.providers.filter((p) => p.enabled).map((p) => p.id);

const providerNames = (ids: readonly ProviderId[]) => listWords(ids.map((id) => PROVIDERS[id].label));

/** The part, for a machine the board has heard from. `providersInUse` is the server's (FleetResponse). */
export function ReadinessPart({
  machine,
  providersInUse,
  anchorRef,
}: {
  machine: Machine;
  providersInUse: readonly ProviderId[] | undefined;
  /** Where the connect summary's "See what's missing" scrolls to. */
  anchorRef?: Ref<HTMLDivElement>;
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
  const projects = useMachineProjects(machine.id).data?.projects ?? NO_PROJECTS;
  if (machine.connection === "needs-update" || !machine.logins) {
    return (
      <Part title="Ready for" ref={anchorRef}>
        <p className="text-xs text-muted-foreground">
          {machine.connection === "needs-update"
            ? "Not read while the machine can't be talked to."
            : "Read once the machine is connected."}
        </p>
      </Part>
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
  const unknown = view.groups.every((g) => g.state === "unknown" || g.state === "ready") && missing.length === 0;
  return (
    <Part
      title="Ready for"
      ref={anchorRef}
      action={
        <Button
          size="xs"
          variant="ghost"
          disabled={check.isPending}
          onClick={() => {
            check.mutate(machine.id);
            runProjectChecks.mutate(machine.id);
          }}
        >
          {check.isPending ? "Checking…" : "Check now"}
        </Button>
      }
    >
      <div className="grid gap-1.5 sm:grid-cols-3">
        {view.groups.map((group) => (
          <Tile key={group.id} group={group} />
        ))}
      </div>
      {missing.length > 0 ? (
        <div className="flex flex-col gap-2">
          <p className="text-xs font-medium">Needs you</p>
          <ul className="grid gap-y-2">
            {missing.map((row) => (
              <CheckRow key={row.id} row={row} machine={machine} fixes={fixesShown} where={folderOf.get(row.id)} />
            ))}
          </ul>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          {unknown && view.groups.some((g) => g.state === "unknown")
            ? `Some checks can't be made yet; nothing is turned off meanwhile.`
            : `Everything the board uses on ${machine.name} is in place.`}
        </p>
      )}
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
                {group.title} <span className="font-normal text-muted-foreground">· {group.what}</span>
              </p>
              <ul className="grid gap-x-4 gap-y-2 sm:grid-cols-2">
                {group.rows.map((row) => (
                  <CheckRow key={row.id} row={row} machine={machine} fixes={fixesShown} />
                ))}
              </ul>
            </div>
          ))}
        </div>
      ) : null}
      <SkillsLine machine={machine} />
      <p className="text-xs text-muted-foreground">
        {view.notChecked.length > 0
          ? `${providerNames(view.notChecked)} ${view.notChecked.length === 1 ? "isn't" : "aren't"} checked: nothing that runs on ${machine.name} uses ${view.notChecked.length === 1 ? "it" : "them"}. `
          : ""}
        Agents on {machine.name} use its own logins and tools.{" "}
        {canFix
          ? `Fix runs only the command it names, on ${machine.name}, then checks again. Logins that open a browser, and anything that needs sudo, stay with you.`
          : "Fix things there yourself; the board checks again within a minute."}
        {projects.some((p) => p.checks) ? ` Each project's checks run every 10 minutes, or now with Check now.` : ""}
      </p>
    </Part>
  );
}

const dismissedKey = (id: string) => storageKey(`machine-connected-seen:${id}`);

function readDismissed(id: string): boolean {
  try {
    return localStorage.getItem(dismissedKey(id)) === "1";
  } catch {
    return false;
  }
}

/**
 * The first day after a machine is connected, a callout on its row says what it can do so far, per kind of work, so
 * nothing is a surprise on the first launch. Got it hides it for good on this browser.
 */
export function ConnectSummary({
  machine,
  providersInUse,
  onShowAll,
}: {
  machine: Machine;
  providersInUse: readonly ProviderId[] | undefined;
  onShowAll: () => void;
}) {
  const [dismissed, setDismissed] = useState(() => readDismissed(machine.id));
  // When the card was opened: the day it shows for is counted from there, not on every render.
  const [now] = useState(() => Date.now());
  if (!showConnectSummary(machine, dismissed, now)) return null;
  const view = machineReadiness(machine, providersInUse);
  const dismiss = () => {
    try {
      localStorage.setItem(dismissedKey(machine.id), "1");
    } catch {
      // Not kept: it shows again next time, and stops after a day anyway.
    }
    setDismissed(true);
  };
  return (
    <div className="px-3 pt-3 sm:px-4">
      <div className="flex flex-col gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2.5 text-sm">
        <p>
          <strong className="font-semibold">{machine.name} is connected.</strong> Here is what it can do so far.
        </p>
        <ul className="grid gap-1.5">
          {view.groups.map((group) => (
            <li key={group.id} className="flex min-w-0 items-start gap-2">
              <MarkBadge mark={GROUP_MARKS[group.state]} />
              <span className="min-w-0 pt-px text-xs">
                <span className="font-semibold">{group.title}</span>{" "}
                <span className="text-muted-foreground">{connectLine(group)}</span>
              </span>
            </li>
          ))}
        </ul>
        <div className="flex flex-wrap items-center gap-2">
          {view.groups.some((g) => g.missing.length > 0) ? (
            <Button size="xs" variant="outline" onClick={onShowAll}>
              See what's missing
            </Button>
          ) : null}
          <Button size="xs" variant="ghost" onClick={dismiss}>
            Got it
          </Button>
        </div>
      </div>
    </div>
  );
}

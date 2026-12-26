import {
  checkCommand,
  listedChecklist,
  PROJECT_CHECKS_MAX,
  PROJECT_PROPOSAL_MAX as PROPOSED_SHOWN,
  type MachineCheckState,
  type Project,
  type ProjectCheck,
  type ProjectCheckFields,
  type ProjectChecklistView,
} from "@repo/contracts";
import { ListChecksIcon } from "lucide-react";
import { useState } from "react";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Spinner } from "~/components/ui/spinner";
import { Switch } from "~/components/ui/switch";
import { formatRelativeTimeLabel } from "~/lib/timestampFormat";
import { cn } from "~/lib/utils";
import {
  addsCheck,
  useProjectChecklist,
  useProposeProjectChecklist,
  useRunProjectChecks,
  useSaveProjectChecklist,
} from "~/state/fleet";
import {
  EMPTY_FORM,
  checklistInput,
  expectWords,
  formOf,
  machineStates,
  proposedLine,
  readForm,
  verifyStepView,
  lastVerifyView,
  type CheckChange,
  type CheckForm,
  type VerifyRunView,
  type VerifyStepView,
} from "./projectChecklist.logic";
import { DetailSection } from "../agents/SplitCard";
import { CopyButton, SettingsNote, SettingsRow, SettingsSubsection } from "../shell/settingsLayout";

// Project settings › Checks (docs/features/fleet.md#a-projects-checklist): what an agent
// proposed from a machine's checkout of the repository, as drafts to accept one by one, the user's own checks, how each
// stands on every machine the project is set up on, and the repository's verify step.

const STATE_BADGES: Record<MachineCheckState, { variant: "success" | "warning" | "error" | "outline"; mark: string }> =
  {
    ok: { variant: "success", mark: "✓" },
    failing: { variant: "warning", mark: "!" },
    missing: { variant: "error", mark: "✕" },
    unknown: { variant: "outline", mark: "?" },
  };

const FIELDS: ReadonlyArray<{ key: keyof CheckForm; label: string; mono?: boolean; wide?: boolean; hint?: string }> = [
  { key: "label", label: "Name" },
  { key: "program", label: "Program", mono: true, hint: "Found on the PATH there" },
  { key: "args", label: "Arguments", mono: true, hint: "Separated by spaces" },
  { key: "minVersion", label: "Lowest version", mono: true, hint: "24, 11.2; optional" },
  { key: "stdoutMatches", label: "Output must match", mono: true, hint: "A regular expression; optional" },
  { key: "exitCode", label: "Exit code", mono: true },
  { key: "fix", label: "How to fix it", wide: true, hint: "Shown to copy; the board never runs it" },
];

function CheckEditor({
  initial,
  pending,
  onSave,
  onCancel,
}: {
  initial: CheckForm;
  pending: boolean;
  onSave: (fields: ProjectCheckFields) => void;
  onCancel: () => void;
}) {
  const [form, setForm] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const save = () => {
    const read = readForm(form);
    if ("error" in read) setError(read.error);
    else onSave(read.fields);
  };
  return (
    <form
      className="flex flex-col gap-2.5"
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
    >
      <div className="grid gap-2 sm:grid-cols-2">
        {FIELDS.map((field) => (
          <label key={field.key} className={cn("flex min-w-0 flex-col gap-1", field.wide && "sm:col-span-2")}>
            <span className="text-xs text-muted-foreground">
              {field.label}
              {field.hint ? <span className="text-muted-foreground/70"> · {field.hint}</span> : null}
            </span>
            <Input
              size="sm"
              className={cn(field.mono && "font-mono")}
              value={form[field.key]}
              onChange={(event) => setForm({ ...form, [field.key]: event.target.value })}
            />
          </label>
        ))}
      </div>
      {error ? <p className="text-xs text-destructive-foreground">{error}</p> : null}
      <div className="flex flex-wrap gap-1.5">
        <Button size="xs" type="submit" busy={pending}>
          Save
        </Button>
        <Button size="xs" variant="ghost" type="button" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

/** One check: what it runs and must show, its fix, and how it stands on each machine; or its editor. */
function CheckItem({
  check,
  view,
  editing,
  saving,
  held,
  onEdit,
  onCancel,
  onSave,
  onAccept,
  onRemove,
}: {
  check: ProjectCheck;
  view: ProjectChecklistView;
  editing: boolean;
  saving: boolean;
  /** A check is being added: the list can't be changed until the server has it. */
  held: boolean;
  onEdit: () => void;
  onCancel: () => void;
  onSave: (fields: ProjectCheckFields) => void;
  onAccept: () => void;
  onRemove: () => void;
}) {
  const draft = !check.accepted;
  return (
    <li
      className={cn(
        "flex min-w-0 flex-col gap-1.5 rounded-lg px-3 py-2.5",
        draft ? "border border-dashed border-info/50 bg-info/4 dark:bg-info/8" : "border border-border/60",
      )}
    >
      {editing ? (
        <CheckEditor initial={formOf(check)} pending={saving} onSave={onSave} onCancel={onCancel} />
      ) : (
        <div className="flex min-w-0 flex-wrap items-start justify-between gap-x-3 gap-y-2">
          <div className="flex min-w-0 flex-1 basis-64 flex-col gap-1">
            <span className="flex flex-wrap items-center gap-1.5">
              <span className="text-sm font-medium">{check.label}</span>
              {draft ? <Badge variant="info">Proposed</Badge> : null}
            </span>
            <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              <code className="min-w-0 rounded bg-muted/60 px-1.5 py-0.5 font-mono text-xs break-all">
                {checkCommand(check)}
              </code>
              <span className="text-xs text-muted-foreground">{expectWords(check.expect)}</span>
            </span>
            {check.fix ? (
              <span className="text-xs break-words text-muted-foreground">
                Fix: <span className="font-mono">{check.fix}</span>
              </span>
            ) : null}
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {check.accepted
              ? machineStates(view, check.id).map(({ machineId, name, row }) => {
                  const badge = STATE_BADGES[row?.state ?? "unknown"];
                  return (
                    <Badge key={machineId} variant={badge.variant} title={row?.detail ?? undefined}>
                      {name} {badge.mark}
                    </Badge>
                  );
                })
              : null}
            {draft ? (
              <Button size="xs" disabled={held} onClick={onAccept}>
                Accept
              </Button>
            ) : null}
            <Button size="xs" variant="ghost" onClick={onEdit}>
              Edit
            </Button>
            <Button size="xs" variant="ghost" disabled={held} onClick={onRemove}>
              {draft ? "Discard" : "Remove"}
            </Button>
          </div>
        </div>
      )}
    </li>
  );
}

/** What the agent's last run left out, and why. */
function generationNote({ dropped, capped }: { dropped: number; capped: number }): string {
  const parts = [
    dropped > 0 ? `${dropped} of the checks the agent proposed broke the rules for a check` : null,
    capped > 0
      ? `${capped} more didn't fit (a proposal keeps ${PROPOSED_SHOWN} checks, and a checklist holds ${PROJECT_CHECKS_MAX})`
      : null,
  ].filter(Boolean);
  return `Left out: ${parts.join("; ")}.`;
}

/** When the checks last ran on each machine, in a line. */
function lastRunLine(view: ProjectChecklistView): string | null {
  if (view.machines.length === 0) return null;
  return view.machines
    .map(({ name, checks }) =>
      checks.running
        ? `${name}: checking…`
        : checks.error
          ? `${name}: ${checks.error}`
          : checks.checkedAt
            ? `${name} ${formatRelativeTimeLabel(checks.checkedAt)}`
            : `${name}: not run yet`,
    )
    .join(" · ");
}

/**
 * The repository's verify step: the file it has, why that isn't one, that it has none, or the one the agent suggests
 * committing; and how it went the last time Review PRs ran it on a merged branch.
 */
function VerifyStepNote({ verify, lastRun }: { verify: VerifyStepView | null; lastRun: VerifyRunView | null }) {
  const found = verify && verify.kind !== "suggested" && verify.found ? ` ${verify.found}` : "";
  return (
    <div className="mt-3 flex min-w-0 flex-col gap-1.5 rounded-lg border border-border/60 px-3 py-2.5 text-xs">
      {verify?.kind === "committed" ? (
        <span>
          <span className="font-medium">Verify step:</span>{" "}
          <code className="rounded bg-muted/60 px-1.5 py-0.5 font-mono break-all">{verify.command}</code>{" "}
          <span className="text-muted-foreground">
            {verify.timeoutMinutes === null ? "" : `(${verify.timeoutMinutes} min at most), `}from{" "}
            <span className="font-mono">{verify.path}</span>
            {found}.
          </span>
        </span>
      ) : verify?.kind === "invalid" ? (
        // The reason names the file itself (readVerifyFile), so the lead doesn't.
        <span>
          <span className="font-medium">Invalid verify step{found}:</span>{" "}
          <span className="break-words text-destructive-foreground">{verify.error}</span>
        </span>
      ) : verify?.kind === "none" ? (
        <span>
          <span className="font-medium">No verify step</span>{" "}
          <span className="text-muted-foreground">
            {found.trim()}: the repository has no <span className="font-mono">{verify.path}</span>.
          </span>
        </span>
      ) : verify?.kind === "suggested" ? (
        <>
          <span className="flex flex-wrap items-center justify-between gap-2">
            <span>
              <span className="font-medium">Suggested verify step:</span>{" "}
              <code className="rounded bg-muted/60 px-1.5 py-0.5 font-mono break-all">{verify.command}</code>{" "}
              <span className="text-muted-foreground">({verify.timeoutMinutes} min at most)</span>
            </span>
            <span className="inline-flex items-center gap-1 text-muted-foreground">
              Copy file
              <CopyButton text={verify.file} label="Copy file" />
            </span>
          </span>
          <span className="text-muted-foreground">{verify.why}</span>
          <pre className="overflow-x-auto rounded bg-muted/60 px-2 py-1.5 font-mono">{verify.file}</pre>
          <span className="text-muted-foreground">
            Commit it at <span className="font-mono">{verify.path}</span> to use it. Nothing writes it to the repository
            for you.
          </span>
        </>
      ) : null}
      {lastRun ? (
        <>
          <span className={lastRun.ok ? "text-muted-foreground" : "text-destructive-foreground"}>{lastRun.line}</span>
          {lastRun.tail ? (
            <pre className="max-h-40 overflow-auto rounded bg-muted/60 px-2 py-1.5 font-mono whitespace-pre-wrap">
              {lastRun.tail}
            </pre>
          ) : null}
        </>
      ) : null}
      <span className="text-muted-foreground">
        After a base merge, a PR keeps its review verdict only with no conflicts and every gate passing on the merged
        branch: CI when it has CI, and the verify step when the repository has one. With neither, it is reviewed again.
        The verify step runs in a fresh checkout with nothing installed, so its command must install the project's
        dependencies first: a script in the repository that installs and then checks.
      </span>
    </div>
  );
}

function ChecklistBody({
  project,
  view,
  startWriting,
}: {
  project: Project;
  view: ProjectChecklistView;
  /** Opens with an empty check to fill in. */
  startWriting: boolean;
}) {
  const save = useSaveProjectChecklist(project.id);
  // Apart from the switches' saves, so that the editor is busy with its own only, and closes when that is done.
  const saveEdit = useSaveProjectChecklist(project.id);
  const adding = saveEdit.isPending && addsCheck(saveEdit.variables);
  const propose = useProposeProjectChecklist(project.id);
  const run = useRunProjectChecks(project.id);
  const [editing, setEditing] = useState<string | null>(startWriting ? "new" : null); // a check's id, or "new"
  const checklist = view.checklist;
  const checks = checklist?.checks ?? [];
  const drafts = checks.filter((c) => !c.accepted).length;
  const generating = view.generation.state === "running" || propose.isPending;
  const proposed = proposedLine(checklist, formatRelativeTimeLabel);
  const verify = verifyStepView(checklist);
  const lastRun = lastVerifyView(checklist, formatRelativeTimeLabel);
  const listed = listedChecklist(checklist);
  const change = (fn: CheckChange) => save.mutate(checklistInput(checklist, fn));
  const done = { onSuccess: () => setEditing(null) };
  const checksRan = lastRunLine(view);
  return (
    <>
      <SettingsRow
        id="project.checks.enabled"
        title="Run the checks"
        description="What this project needs on a machine beyond its own tools."
        info="An agent proposes them from a machine's checkout of the repository; the board runs the accepted checks on each machine it's set up on every 10 minutes, with no shell, and never installs anything."
        status={
          generating ? (
            <span className="inline-flex items-center gap-1.5">
              <Spinner className="size-3" />
              {view.generation.machine
                ? `Reading the repository on ${view.generation.machine}…`
                : "Reading the repository…"}
            </span>
          ) : view.generation.state === "failed" ? (
            <span className="text-destructive-foreground">
              {view.generation.machine ? `On ${view.generation.machine}: ` : ""}
              {view.generation.error}
            </span>
          ) : view.generation.dropped + view.generation.capped > 0 ? (
            `${proposed ? `${proposed} ` : ""}${generationNote(view.generation)}`
          ) : (
            proposed
          )
        }
        control={
          <>
            <Button size="sm" variant="outline" disabled={generating} onClick={() => propose.mutate(undefined)}>
              {listed ? "Propose again" : "Propose checks"}
            </Button>
            {listed ? (
              <Switch
                aria-label="Run the checks"
                checked={listed.enabled}
                disabled={adding}
                onCheckedChange={(enabled) => save.mutate(checklistInput(checklist, undefined, enabled))}
              />
            ) : null}
          </>
        }
      >
        {view.stale ? (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-warning/8 px-3 py-2 text-xs dark:bg-warning/16">
            <span>
              <span className="font-medium">The checklist may be out of date.</span> The project's lockfiles, version
              files or CI workflows on a machine changed since it was proposed.
            </span>
            <Button size="xs" variant="outline" disabled={generating} onClick={() => propose.mutate(undefined)}>
              Propose again
            </Button>
          </div>
        ) : null}
      </SettingsRow>
      <SettingsRow
        id="project.checks.list"
        title="Checks"
        description={
          !listed
            ? "None yet."
            : !listed.enabled
              ? "Off: no check runs, and no machine shows any of this project's."
              : drafts > 0
                ? `${drafts} proposed by the agent from the repository. Nothing runs until you accept it.`
                : view.machines.length === 0
                  ? "Set up the project's folder on a machine, on this page, for them to run there."
                  : `Last run: ${checksRan}.`
        }
        control={
          <>
            {checklist?.enabled && view.machines.length > 0 ? (
              <Button size="sm" variant="ghost" busy={run.isPending} onClick={() => run.mutate(undefined)}>
                Run now
              </Button>
            ) : null}
            <Button size="sm" variant="outline" disabled={editing === "new"} onClick={() => setEditing("new")}>
              Add a check
            </Button>
          </>
        }
      >
        {checks.length > 0 || editing === "new" ? (
          <ul className={cn("mt-3 flex flex-col gap-1.5", checklist && !checklist.enabled && "opacity-60")}>
            {checks.map((check) => (
              <CheckItem
                key={check.id}
                check={check}
                view={view}
                editing={editing === check.id}
                saving={saveEdit.isPending}
                held={adding}
                onEdit={() => setEditing(check.id)}
                onCancel={() => setEditing(null)}
                onSave={(fields) =>
                  saveEdit.mutate(
                    checklistInput(checklist, (all) => all.map((c) => (c.id === check.id ? { ...c, ...fields } : c))),
                    done,
                  )
                }
                onAccept={() => change((all) => all.map((c) => (c.id === check.id ? { ...c, accepted: true } : c)))}
                onRemove={() => change((all) => all.filter((c) => c.id !== check.id))}
              />
            ))}
            {editing === "new" ? (
              <li className="rounded-lg border border-border/60 px-3 py-2.5">
                <CheckEditor
                  initial={EMPTY_FORM}
                  pending={saveEdit.isPending}
                  onCancel={() => setEditing(null)}
                  onSave={(fields) =>
                    saveEdit.mutate(
                      checklistInput(checklist, (all) => [...all, { ...fields, accepted: true }]),
                      done,
                    )
                  }
                />
              </li>
            ) : null}
          </ul>
        ) : null}
        {verify || lastRun ? <VerifyStepNote verify={verify} lastRun={lastRun} /> : null}
      </SettingsRow>
    </>
  );
}

/**
 * The section, for a project whose files a machine has and an agent there can read: one with a repository a machine
 * sets up, or a folder on a machine (`onMachine`), which the checks and proposals run in as they do in a checkout.
 * Until there is a check, one row says what they are for.
 */
export function ProjectChecklistSection({ project }: { project: Project }) {
  const query = useProjectChecklist(project.id);
  const propose = useProposeProjectChecklist(project.id);
  const [writing, setWriting] = useState(false);
  const view = query.data;
  const empty = view && !view.checklist && view.generation.state === "idle" && !propose.isPending && !writing;
  return (
    <SettingsSubsection id="project.checks">
      <DetailSection
        title="Checks"
        info="Things this project needs on a machine, such as a Node version or a running database. Accepted checks run there every 10 minutes. Nothing is ever installed."
      >
        {!view ? (
          <SettingsNote>{query.error ? query.error.message : "Loading the checklist…"}</SettingsNote>
        ) : empty ? (
          <SettingsRow
            id="project.checks.enabled"
            title="No checks yet"
            description="An agent can read the repository and suggest what a machine needs to work on it."
            control={
              <>
                <Button size="sm" variant="ghost-muted" onClick={() => setWriting(true)}>
                  Write my own
                </Button>
                <Button size="sm" variant="outline" onClick={() => propose.mutate(undefined)}>
                  <ListChecksIcon />
                  Suggest checks
                </Button>
              </>
            }
          />
        ) : (
          <ChecklistBody project={project} view={view} startWriting={writing} />
        )}
      </DetailSection>
    </SettingsSubsection>
  );
}

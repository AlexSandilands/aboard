import type { CopiedEvent, CopiedFinding, TaskState } from "@repo/contracts";

// What a machine still says of a task it lost (docs/features/fleet.md#late-updates): none of it is applied, and what it
// did is written out in the task's Logbook, in full, so nothing of it is gone.

/** One thing the machine changed: what, and the text it wrote there, when it wrote any. */
export interface LateChange {
  what: string;
  text?: string;
}

/** Only what was added, for text a machine appended to. */
const addedText = (before: string | null | undefined, after: string): string =>
  before && after.startsWith(before) ? after.slice(before.length).trim() : after;

const change = (what: string, text?: string | null): LateChange => (text ? { what, text } : { what });

/** A finding as an item of a list: all of one that is new, what came of one the board knew. Nothing when unchanged. */
function findingText(old: CopiedFinding | undefined, finding: CopiedFinding): string[] {
  const resolved = finding.resolutionNote === old?.resolutionNote ? null : finding.resolutionNote;
  if (old?.status === finding.status && !resolved) return [];
  const at = finding.file ? `, ${finding.file}${finding.line === null ? "" : `:${finding.line}`}` : "";
  const parts = [
    ...(old ? [] : [finding.body, finding.suggestion && `Suggestion: ${finding.suggestion}`]),
    resolved && `Resolution: ${resolved}`,
  ].filter((part): part is string => !!part);
  const head = `- ${finding.title} (${finding.severity}, ${finding.status.replaceAll("_", " ")}${at})`;
  return [[head, ...parts.map((part) => part.replace(/^(?=.)/gm, "  "))].join("\n")];
}

/**
 * What changed on the task there between two of its states, with the notes logged meanwhile. Fields that say nothing of
 * the work are left out: the Sail flag, which the board turned off itself, and timestamps.
 */
export function lateChanges(before: TaskState, after: TaskState, events: readonly CopiedEvent[] = []): LateChange[] {
  const out: LateChange[] = [];
  const [a, b] = [before.task, after.task];
  if (a.status !== b.status) out.push(change(`moved it from ${a.status} to ${b.status}`));
  if (b.resolution && a.resolution !== b.resolution) {
    out.push(change(`closed it as ${b.resolution.replaceAll("_", " ")}`));
  }
  if (a.title !== b.title) out.push(change("renamed it", b.title));
  if (a.description !== b.description) out.push(change("changed the description", b.description));
  if (a.planContext !== b.planContext) out.push(change("changed the plan's context", b.planContext));
  if (b.attentionRequest && a.attentionRequest?.requestedAt !== b.attentionRequest.requestedAt) {
    out.push(change("asked for you", b.attentionRequest.message));
  }

  const stepsOf = (state: TaskState) =>
    state.phases.flatMap((phase, p) =>
      phase.steps.map((step, s) => ({ ...step, label: `step ${p + 1}.${s + 1} "${step.title}"` })),
    );
  const steps = new Map(stepsOf(before).map((step) => [step.id, step]));
  for (const step of stepsOf(after)) {
    const old = steps.get(step.id);
    steps.delete(step.id);
    if (!old) {
      out.push(change(`added ${step.label} (${step.status})`, step.notes));
      continue;
    }
    const noted = step.notes !== old.notes;
    if (step.status === old.status && !noted && step.title === old.title) continue;
    out.push(
      change(
        step.status !== old.status ? `marked ${step.label} ${step.status.replace("_", " ")}` : `edited ${step.label}`,
        noted && step.notes ? addedText(old.notes, step.notes) : null,
      ),
    );
  }
  for (const step of steps.values()) out.push(change(`removed ${step.label}`));

  const links = new Set(before.links.map((link) => `${link.kind} ${link.url}`));
  for (const link of after.links) {
    if (!links.has(`${link.kind} ${link.url}`)) out.push(change(`linked ${link.label ?? link.url}`, link.url));
  }
  const labels = after.labels.filter((label) => !before.labels.includes(label));
  if (labels.length > 0) out.push(change(`labelled it ${labels.join(", ")}`));
  const rounds = new Map((before.reviews ?? []).map((round) => [round.id, round]));
  for (const round of after.reviews ?? []) {
    const old = rounds.get(round.id);
    const known = new Map(old?.findings.map((finding) => [finding.id, finding]));
    const findings = round.findings.flatMap((finding) => findingText(known.get(finding.id), finding));
    const summary = round.summary === old?.summary ? null : round.summary;
    const error = round.error === old?.error ? null : round.error;
    if (old?.status === round.status && !summary && !error && findings.length === 0) continue;
    out.push(
      change(
        `review round ${round.round} is ${round.status.replaceAll("_", " ")}`,
        [summary, error, ...findings].filter(Boolean).join("\n"),
      ),
    );
  }
  for (const event of events) {
    if (event.type === "note" && typeof event.payload.text === "string")
      out.push(change("wrote a note", event.payload.text));
  }
  return out;
}

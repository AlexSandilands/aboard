import type { AttentionReason, NotMerging } from "@repo/contracts";

import { offersHandOver, type MachineNeed } from "./runOn.logic";
import { PR_ATTENTION, SECTION_ATTENTION, SECTION_TITLES, type SectionId } from "./sections.logic";

/** Reasons Now has no flag row for: those with a row of their own, which says more and has their Dismiss. */
const OWN_ROW: ReadonlySet<AttentionReason["kind"]> = new Set(["agent_request", "import_failed", "choose_machine"]);

/** The reasons Now lists as flags: every one but those shown elsewhere on the page. */
export function stripFlags<T extends Pick<AttentionReason, "kind">>(reasons: ReadonlyArray<T>): T[] {
  return reasons.filter((r) => !OWN_ROW.has(r.kind));
}

/** The flags about one pull request of the task, for its own row: the server keys each by its link (derive.ts). */
export function prFlags<T extends Pick<AttentionReason, "kind" | "key">>(
  reasons: ReadonlyArray<T>,
  linkId: string,
): T[] {
  return reasons.filter((r) => PR_ATTENTION.includes(r.kind) && r.key.startsWith(`pr:${linkId}:`));
}

type Flag = Pick<AttentionReason, "kind" | "key">;

/**
 * The pull request whose row offers to hand the stuck task to a machine: the first one with a flag a machine can fix, as
 * the offer is about the task and so is made once. Null when there is none.
 */
export function handOverLinkId(reasons: ReadonlyArray<Flag>, prs: ReadonlyArray<{ id: string }>): string | null {
  return prs.find((pr) => prFlags(reasons, pr.id).some((flag) => offersHandOver(flag.kind)))?.id ?? null;
}

/**
 * What whyNotMerging (the server) says for the problems a pull request's flags are about. Were one worded differently, its row
 * would say the same thing twice, and never hide a reason.
 */
const FLAG_REASONS: ReadonlyArray<[AttentionReason["kind"], RegExp]> = [
  ["pr_checks_failing", /^its checks are failing$/],
  ["pr_changes_requested", /^a reviewer requested changes on PR #\d+$/],
  ["pr_conflict", /^PR #\d+ conflicts with /],
];

/**
 * The pull request whose row says why Sail isn't merging, or null when a flag on it already does. The reason is the task's,
 * so one row has it: that of the pull request it names or is about, else the first. `live`: the open and draft ones.
 */
export function notMergingLinkId(
  notMerging: NotMerging,
  reasons: ReadonlyArray<Flag>,
  live: ReadonlyArray<{ id: string; ref: { number: number } | null }>,
): string | null {
  const { reason } = notMerging;
  const kind = FLAG_REASONS.find(([, words]) => words.test(reason))?.[0];
  const says = (id: string) => prFlags(reasons, id).some((flag) => flag.kind === kind);
  const number = Number(/\bPR #(\d+)/.exec(reason)?.[1]);
  const link = live.find((l) => l.ref?.number === number) ?? live.find((l) => says(l.id)) ?? live[0];
  return link && !says(link.id) ? link.id : null;
}

/**
 * Now's row on the machine the task needs: what it waits for, or that one has to be chosen, which the header's Run on is
 * for. `flag` is Sail's while it stands, for the row's Dismiss; it is shown on its own while the need isn't known.
 */
export function machineNote<T extends Pick<AttentionReason, "kind">>(
  need: MachineNeed | null,
  reasons: ReadonlyArray<T>,
): { title: string; detail: string; choose: boolean; flag: T | null } | null {
  const flag = reasons.find((r) => r.kind === "choose_machine") ?? null;
  if (need) return { title: need.title, detail: need.detail, choose: need.kind === "choose", flag };
  return flag && { title: "Choose a machine", detail: "Sail can't start this without one", choose: true, flag };
}

/** Where a flag comes from ("Sessions", "Pull request"), so its row says where to look; null for none. */
export function flagSection(kind: AttentionReason["kind"]): string | null {
  if (PR_ATTENTION.includes(kind)) return "Pull request";
  const id = (Object.keys(SECTION_ATTENTION) as SectionId[]).find((s) => SECTION_ATTENTION[s]?.includes(kind));
  return id ? SECTION_TITLES[id] : null;
}

/**
 * A flag as a short heading and what it says: where it comes from is the heading, with the automation of Sail's
 * ("Review PRs: it failed" is two things). One from nowhere in particular is its own heading.
 */
export function flagText(flag: Pick<AttentionReason, "kind" | "message">): { name: string; message: string | null } {
  const from = flagSection(flag.kind);
  if (!from) return { name: flag.message, message: null };
  const split = flag.kind === "sail" ? /^([^:]{1,40}): (.+)$/s.exec(flag.message) : null;
  if (!split) return { name: from, message: flag.message };
  return { name: `${from} · ${split[1]}`, message: split[2]!.charAt(0).toUpperCase() + split[2]!.slice(1) };
}

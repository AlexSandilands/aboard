import type { AttentionReason } from "@repo/contracts";

import { PR_ATTENTION, SECTION_ATTENTION, SECTION_TITLES, type SectionId } from "./sections.logic";

/**
 * Reasons Now has no flag row for: those with a row of their own, which says more and has their Dismiss, and
 * choosing a machine, which the header's Run on is for.
 */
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

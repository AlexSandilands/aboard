import { z } from "zod";
import type { TaskLink } from "../schemas.ts";
import type { PrReviewRunOutput } from "./prReview.ts";

// The user's sign-off on what PR reviewers asked a person to settle ("Needs a person: …",
// docs/features/sail.md#sign-off). It covers the requests it was given for and nothing else: ordinary findings hold a
// merge until they are fixed, and a later review that asks for something new holds it until the user signs that off too.

/** One request the user signed off. */
export const SignOff = z.object({
  /** The pull request's link, as the review that asked has it. */
  linkId: z.string(),
  /** The request's title, as the reviewer wrote it. */
  request: z.string(),
  by: z.string(),
  at: z.string(),
});
export type SignOff = z.infer<typeof SignOff>;

/** One request a reviewer makes of the user, on the pull request it is about: another's may have the same title. */
export const SignOffRequest = SignOff.pick({ linkId: true }).extend({ request: z.string().min(1) });
export type SignOffRequest = z.infer<typeof SignOffRequest>;

/** The requests somebody at the board was shown, and signs off. */
export const SignOffInput = z.object({ requests: z.array(SignOffRequest).min(1).max(100) });
export type SignOffInput = z.infer<typeof SignOffInput>;

/**
 * What two titles of one request share. The reviewer is told that a title it used before means the same request
 * (reviewPrompt), so only case, spacing and the full stop are looked past: in any other words it asks again.
 */
export const signOffKey = (title: string): string =>
  title
    .trim()
    .replace(/\s+/g, " ")
    .replace(/[.?!]+$/, "")
    .toLowerCase();

/** The keys of what the user signed off on one pull request. */
export const signedOffOn = (signOffs: readonly SignOff[] | null | undefined, linkId: string): ReadonlySet<string> =>
  new Set((signOffs ?? []).filter((s) => s.linkId === linkId).map((s) => signOffKey(s.request)));

/** The requests of `titles` nobody signed off, each once. */
export function notSignedOff(titles: readonly string[], signedOff: ReadonlySet<string>): string[] {
  const left = new Map<string, string>();
  for (const title of titles) {
    const key = signOffKey(title);
    if (!signedOff.has(key) && !left.has(key)) left.set(key, title);
  }
  return [...left.values()];
}

/** The requests of one pull request, as a reader is shown them. */
export interface SignOffAsk {
  linkId: string;
  /** Which pull request it is ("#7"), when the task has others it could be; null when it has one. */
  pr: string | null;
  requests: string[];
}

/** What waits for the user's sign-off, by pull request in the order of the task's links. */
export function signOffAsksByPr(waiting: readonly SignOffRequest[], links: readonly TaskLink[]): SignOffAsk[] {
  const prs = links.flatMap((link) => (link.kind === "pr" ? [link] : []));
  const oneRepository = new Set(prs.map((link) => link.ref?.repo)).size === 1;
  return prs.flatMap(({ id, ref, url }): SignOffAsk[] => {
    const requests = waiting.filter((w) => w.linkId === id).map((w) => w.request);
    if (requests.length === 0) return [];
    const pr = ref ? `${oneRepository ? "" : ref.repo}#${ref.number}` : url;
    return [{ linkId: id, pr: prs.length > 1 ? pr : null, requests }];
  });
}

/** How many of a review's `actionable` points are requests, which are the user's to settle and never Fix PRs' to fix. */
const requestPoints = (review: Pick<PrReviewRunOutput, "requests" | "needsPerson">): number =>
  review.requests ?? review.needsPerson?.length ?? 0;

/** How many of a review's `actionable` points are Fix PRs' to fix. */
export const pointsToFix = (review: Pick<PrReviewRunOutput, "actionable" | "requests" | "needsPerson">): number =>
  Math.max(0, review.actionable - requestPoints(review));

/**
 * A review's verdict with the requests the user signed off taken out: what anything that merges, fixes or asks acts on.
 * Its other points stay, whatever their severity.
 */
export function withSignOffs(review: PrReviewRunOutput, signedOff: ReadonlySet<string>): PrReviewRunOutput {
  const asked = review.needsPerson ?? [];
  const left = asked.filter((title) => !signedOff.has(signOffKey(title)));
  if (left.length === asked.length) return review;
  // One from before `requests` may have a request that isn't in `actionable`, being rated too low, beside a finding that
  // is: the two can be told apart only when it had no other point. Otherwise it holds, as before.
  const { blocking, major, minor, nit } = review.counts;
  if (review.requests === undefined && blocking + major + minor + nit !== asked.length) return review;
  const actionable = Math.max(review.actionable - (asked.length - left.length), left.length);
  return {
    ...review,
    actionable,
    needsPerson: left,
    requests: left.length,
    handoff: actionable === 0 ? "clean" : review.handoff,
  };
}

const PREFIX = /^\s*needs a person:\s*/i;

/** A request's title without the marker, for a sentence that says it asks the user: "decide the price". */
export const requestText = (title: string): string => title.replace(PREFIX, "").trim() || title.trim();

const WAITS = "a reviewer asks for the user's sign-off";

/** Why a pull request isn't merged while requests stand. */
export const signOffReason = (requests: readonly string[]): string =>
  `${WAITS}: ${requests.map(requestText).join("; ")}`;

/** What else a reason for not merging says, for a reader told of the requests by themselves. Null: nothing else. */
export function besidesSignOff(reason: string): string | null {
  const at = reason.indexOf(WAITS);
  return at < 0 ? reason : reason.slice(0, at).replace(/, and $/, "") || null;
}

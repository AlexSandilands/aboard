/** A release as `gh release view --json` gives it. */
export interface Draft {
  tagName: string;
  isDraft: boolean;
  isPrerelease: boolean;
  /** What GitHub puts the tag on when the draft is published: a branch, or a commit. */
  targetCommitish: string;
}

/** Why a draft mustn't be published now, or null. */
export function notReady(
  { isDraft, targetCommitish: target }: Draft,
  { tagged, isGreen }: { tagged: string | null; isGreen: (commit: string) => boolean },
): string | null {
  if (!isDraft) return "it is published already.";
  if (!/^[0-9a-f]{40}$/.test(target)) {
    return `it targets ${target}, which moves. Point it at one commit with a green full run: gh release edit <tag> --target <full sha>`;
  }
  // GitHub leaves a tag that is there where it is, whatever the draft targets.
  if (tagged && tagged !== target) return `its tag is on ${tagged} already, and the draft targets ${target}.`;
  if (!isGreen(target)) return `the newest full run of ${target} isn't green, or there is none.`;
  return null;
}

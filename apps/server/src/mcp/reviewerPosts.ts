import type { PostStanding } from "../integrations/git/gitHost.ts";

// Whose comments a PR reviewer reads (docs/decisions/0055-pr-reviewers-read-everything-but-strangers-comments.md): on a
// public repository anyone can comment on a pull request, and a reviewer can read any file, so what a stranger wrote is
// left out. It changes only what the agent reads: the approval gate and Fix PRs read every post.

/** A comment or thread reply, as the filter reads it. */
export type ReviewerPost = PostStanding & { author: string | null };

/** Whose posts a reviewer reads whatever access the host shows them to have. */
export interface ReviewerReads {
  /** The PR's author, as the host's REST API names them (a bot as `name[bot]`, so no person of that name matches). */
  prAuthor: string | null;
  /** Logins: the People list and the accounts the board posts under (PrSlice.people). */
  people: readonly string[];
}

/**
 * Whether a reviewer may see a post: the user's and Sail's own, the PR author's, one by somebody on the list or with
 * access to the repository, or a bot's. Sail's mark in the text counts for nothing, since anyone can copy it.
 */
export function reviewerMaySee(post: ReviewerPost, { prAuthor, people }: ReviewerReads): boolean {
  if (post.own || post.trusted || post.bot) return true;
  if (post.author === null) return false;
  const author = post.author.toLowerCase();
  return author === prAuthor?.toLowerCase() || people.some((login) => login.toLowerCase() === author);
}

/** Says how many posts were left out, never whose or what they said; empty when none were. */
export const leftOut = (hidden: number): string =>
  hidden === 0
    ? ""
    : `${hidden} comment${hidden === 1 ? "" : "s"} from people without access to the repository ${hidden === 1 ? "was" : "were"} left out.`;

// The commit message the board writes when it squash-merges a PR. A host's default stacks every commit's message,
// so trailers such as Co-Authored-By land in the middle of it and, once an epic's branch is rebased onto the default
// branch, on main as they are.

export interface SquashCommit {
  /** The commit's first line. */
  headline: string;
  /** The rest of the message, without the headline. */
  body: string;
  /** A merge commit (the base merged in), which the message leaves out. */
  isMerge: boolean;
}

export interface SquashSource {
  title: string;
  number: number;
  commits: readonly SquashCommit[];
  /** False when the host gave only some of the PR's commits: the body is left out, the trailers come from those. */
  complete: boolean;
}

export interface CommitMessage {
  headline: string;
  body: string;
}

/** `Key: value`, as git reads a trailer; the key has no spaces. */
const TRAILER = /^([A-Za-z0-9][A-Za-z0-9-]*)\s*:\s*(\S.*)$/;

interface Trailer {
  key: string;
  /** The trailer as written, continuation lines included. */
  text: string;
  /** Its value, folded to one line, to compare. */
  value: string;
}

/**
 * Splits a commit body into its text and its trailers, the way git does: the trailers are the last paragraph when
 * every line of it is a trailer or a continuation of one (a line starting with whitespace).
 */
function splitTrailers(body: string): { text: string; trailers: Trailer[] } {
  const trimmed = body.replace(/\r\n/g, "\n").trimEnd();
  const cut = trimmed.lastIndexOf("\n\n");
  const last = cut === -1 ? trimmed : trimmed.slice(cut + 2);
  const lines = last.split("\n");
  const trailers: Trailer[] = [];
  for (const line of lines) {
    const match = TRAILER.exec(line);
    if (match) {
      trailers.push({ key: match[1]!, text: line.trimEnd(), value: match[2]!.trim() });
    } else if (/^\s+\S/.test(line) && trailers.length > 0) {
      const prev = trailers[trailers.length - 1]!;
      prev.text += `\n${line.trimEnd()}`;
      prev.value += ` ${line.trim()}`;
    } else {
      return { text: trimmed.trim(), trailers: [] };
    }
  }
  if (trailers.length === 0) return { text: trimmed.trim(), trailers: [] };
  return { text: cut === -1 ? "" : trimmed.slice(0, cut).trim(), trailers };
}

/**
 * The squash commit's message: the PR title with its number, a body (the one commit's own body, or each commit's
 * subject as a list), and every commit's trailers once at the end. Trailers count as the same when their keys match
 * ignoring case and their values match; the first spelling seen is kept.
 */
export function squashCommitMessage(source: SquashSource): CommitMessage {
  const commits = source.commits.filter((c) => !c.isMerge);
  const seen = new Set<string>();
  const trailers: string[] = [];
  const texts: string[] = [];
  for (const commit of commits) {
    const split = splitTrailers(commit.body);
    texts.push(split.text);
    for (const trailer of split.trailers) {
      const id = `${trailer.key.toLowerCase()}\n${trailer.value}`;
      if (seen.has(id)) continue;
      seen.add(id);
      trailers.push(trailer.text);
    }
  }
  const text = !source.complete
    ? ""
    : commits.length === 1
      ? texts[0]!
      : commits.map((c) => `- ${c.headline.trim()}`).join("\n");
  const body = [text, trailers.join("\n")].filter((part) => part.length > 0).join("\n\n");
  return { headline: `${source.title.trim()} (#${source.number})`, body };
}

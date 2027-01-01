// Which failures pass on their own (docs/features/sail.md#passing-errors): what Sail tries again by itself, and what
// lets an auto-pause lift itself. Short and strict on purpose: anything not listed is lasting, as a loose match could
// hide a real fault.

/**
 * What git says when another git holds a lock, or moved a ref since this one read it. Not every "cannot lock ref" is
 * one: a branch in the way (`'x/y' exists; cannot create 'x'`), a full disk or a folder it may not write to stay.
 */
const LOCKED: readonly RegExp[] = [
  // A ref's, the index's or packed-refs' lock file, with or without "cannot lock ref '…': " before it.
  /\bunable to create '[^'\n]*\/(?:index|packed-refs|HEAD|refs\/[^'\n]+)\.lock': File exists\b/i,
  /\bcannot lock ref '[^'\n]+': is at [0-9a-f]{40,64} but expected [0-9a-f]{40,64}\b/i,
  // Two fetches that both bring a new branch. Of a local branch it says the name is taken, which stays so.
  /\bcannot lock ref 'refs\/remotes\/[^'\n]+': reference already exists\b/i,
];

/**
 * The network failing, or a git host that is down behind its proxy (502 to 504), as git, ssh, Node and the git host's
 * client word it. Not a git command stopped at its time limit: that may be the network, but also a prompt nobody
 * answers or a fetch too large for it, which stay.
 */
const NETWORK: readonly RegExp[] = [
  /\bunable to access '[^'\n]*': (?:Could not resolve host|Failed to connect to|Resolving timed out|(?:Connection|Operation) timed out|(?:Recv|Send) failure: (?:Connection reset by peer|(?:Connection|Operation) timed out)|The requested URL returned error: 50[234]\b)/i,
  /\bssh: Could not resolve hostname /i,
  /\bssh: connect to host \S+ port \d+: (?:Connection timed out|Operation timed out|Network is unreachable|No route to host)/i,
  /\bgetaddrinfo (?:EAI_AGAIN|ENOTFOUND)\b/,
  /\b(?:connect|read|write) (?:ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH)\b/,
  /\bCould not reach GitHub at \S/,
  /\bGitHub at \S+ timed out\b/,
  /\berror connecting to \S+\s+check your internet connection\b/i,
];

/** Said beside one of the above, it isn't the lock or the network alone: trying again meets it again. */
const LASTING =
  /' exists; cannot create '|permission denied|authentication failed|no space left on device|read-only file system|unable to resolve reference/i;

const matches = (text: string, patterns: readonly RegExp[]): boolean =>
  !LASTING.test(text) && patterns.some((pattern) => pattern.test(text));

/** Whether git failed only because another git was in the way: a locked ref or index, or a ref that moved meanwhile. */
export const isLockedError = (text: string): boolean => matches(text, LOCKED);

/** Whether an error passes on its own: a locked ref or index, or the network. */
export const isPassingError = (text: string | null | undefined): boolean =>
  !!text && matches(text, [...LOCKED, ...NETWORK]);

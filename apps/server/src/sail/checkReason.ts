import { stripVTControlCharacters } from "node:util";
import { isPassingError } from "@repo/contracts";
import { scrub } from "../logging.ts";

// Why a check script failed, read from its stderr for the run's error (docs/features/sail.md#check-scripts). Sail also
// reads there whether it passes by itself, so only what ended the script goes in: a network warning it got over mustn't
// make another fault look like one. All of stderr is in the run's detail. Credentials are masked here, as the error is
// shown in more places than the detail: the inbox, a push notification, the pause's reason.

const LINE_MAX = 300;
const LINES_MAX = 6;

/** Lines that say nothing without the one before them: git's and gh's advice, git's line after ssh's own. */
const GOES_ON =
  /^(?:fatal: Could not read from remote repository\b|Please make sure you have the correct access rights|and the repository exists\.|check your internet connection\b|\s|$)/i;
/** The first line of an error as Node prints it: `TypeError: …`, `Error [ERR_X]: …`. */
const ERROR_HEAD = /^(?:Uncaught )?[\w$.]*(?:Error|Exception)(?: \[[^\]]+\])?(?::|$)/;
const STACK_LINE = /^\s+at /;
/** What may follow an error's message as Node prints it: its stack and its fields, a cause among them. */
const AFTER_MESSAGE = /^(?:\s|\}|$)/;

/**
 * git, gh or ssh failing as Node and Python report it when they only know how it exited: what it said itself went
 * straight to stderr, above. Only these, as another command may have failed in silence below an old warning.
 */
const ONLY_EXITED =
  /^(?:Error: Command failed: |(?:subprocess\.)?CalledProcessError: Command '(?:\[')?)(?:\S*\/)?(?:git|gh|ssh)\b/;
/** What comes before an error's message: the place and code Node shows, and Python's traceback. */
const BEFORE_MESSAGE = /^(?:\s|$|\S+:\d+$|Traceback \(most recent call last\):)/;

const clip = (line: string): string => (line.length > LINE_MAX ? `${line.slice(0, LINE_MAX)}…` : line);

/** The lines of the error that ended the script, oldest first. */
function lastError(lines: readonly string[]): string[] {
  let end = lines.length - 1;
  while (end > 0 && AFTER_MESSAGE.test(lines[end]!)) end -= 1;
  const after = lines.slice(end + 1);
  const lastSaid = (until: number): string[] => {
    let start = until;
    while (start > 0 && GOES_ON.test(lines[start]!)) start -= 1;
    return lines.slice(start, until + 1);
  };
  const withOutput = (head: number, message: string[]): string[] => {
    if (message.length > 1 || !ONLY_EXITED.test(message[0]!)) return message;
    let before = head - 1;
    while (before >= 0 && BEFORE_MESSAGE.test(lines[before]!)) before -= 1;
    return before < 0 ? message : [...lastSaid(before), ...message];
  };
  if (after.some((line) => STACK_LINE.test(line))) {
    let head = end;
    while (head > 0 && !ERROR_HEAD.test(lines[head]!) && !STACK_LINE.test(lines[head]!)) head -= 1;
    const cause = after.map((line) => /^\s+\[cause\]: (.+?)(?: \{)?$/.exec(line)?.[1]).find(Boolean);
    const message = ERROR_HEAD.test(lines[head]!) ? lines.slice(head, end + 1) : [lines[end]!];
    return cause ? [...message, `Caused by: ${cause}`] : withOutput(head, message);
  }
  const said = lastSaid(lines.length - 1);
  return withOutput(lines.length - said.length, said);
}

/** What a failed check said was wrong, in a few lines; null when it said nothing. */
export function checkReason(stderr: string): string | null {
  const lines = scrub(stripVTControlCharacters(stderr))
    .split(/\r?\n/)
    // An error nobody caught at a module's top level is printed in brackets.
    .map((line) => line.trimEnd().replace(/^\[([\w$.]*Error\b.*)\](?: \{)?$/, "$1"))
    .filter((line) => !/^Node\.js v\d/.test(line));
  while (lines.at(-1) === "") lines.pop();
  if (lines.length === 0) return null;
  const said = lastError(lines).filter((line) => line !== "");
  // The first says what failed and the last ones why.
  const kept = said.length > LINES_MAX ? [said[0]!, ...said.slice(1 - LINES_MAX)] : said;
  const reason = kept.map(clip).join("\n").trim();
  if (isPassingError(reason) && !isPassingError(stderr)) {
    // Something lasting was said too, before it or in what was left out: trying again meets that again.
    const lasting = lines.findLast((line) => !isPassingError(`${reason}\n${line}`));
    return lasting ? clip(lasting.trim()) : null;
  }
  return reason || null;
}

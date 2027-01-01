import { stripVTControlCharacters } from "node:util";
import { isPassingError } from "@repo/contracts";
import { scrub } from "../logging.ts";

// Why a check script failed, read from its stderr for the run's error (docs/features/sail.md#check-scripts). Sail also
// reads there whether it passes by itself, so only what ended the script goes in: a network warning it got over mustn't
// make another fault look like one. All of stderr is in the run's detail. Credentials are masked here and commands lose
// their arguments, as the error is shown in more places than the detail: the inbox, a push notification, the pause's reason.

const MASK = "***";
const LINE_MAX = 300;
const LINES_MAX = 6;

/** git's advice below a lock it couldn't take, in old and new versions: nothing of the failure itself. */
const LOCK_ADVICE =
  /^(?:Another git process seems to be running in this repository|an editor opened by 'git commit'|are terminated then try again|may have crashed in this repository earlier|remove the file manually to continue)/;
/** Lines that say nothing without the one before them: git's and gh's advice, git's line after ssh's own. */
const GOES_ON =
  /^(?:fatal: Could not read from remote repository\b|Please make sure you have the correct access rights|and the repository exists\.|check your internet connection\b|$)/i;
/** The first line of an error as Node prints it: `TypeError: …`, `Error [ERR_X]: …`, `CheckFailed: …`. */
const ERROR_HEAD = /^(?:Uncaught )?(?:[A-Z][\w$.]*|[\w$.]*(?:Error|Exception))(?: \[[^\]]+\])?:(?: |$)/;
/** Points at the code that threw, which Node shows above an error nobody caught. */
const CARET = /^\s*\^+$/;
const STACK_LINE = /^\s+at /;
/** What may follow an error's message as Node prints it: its stack and its fields, a cause among them. */
const AFTER_MESSAGE = /^(?:\s|\}|$)/;

/** An option or header that carries a credential, wherever it is said. What `scrub` masks is masked before. */
const CREDENTIALS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b([Bb]asic\s+)(?=\S*[A-Z0-9=])[A-Za-z0-9+/_-]{4,}={0,2}/g, `$1${MASK}`],
  [/((?:^|\s)(?:-u|-U|--user|--proxy-user)[\s=]*["']?)[^\s:"']+:[^\s"']+/g, `$1${MASK}`],
  [
    /(\b[\w-]*(?:api[-_]?key|token|secret|password|passwd)["']?\s*[:=]\s*["']?|\bauthorization["']?\s*[:=]\s*["']?(?:\w+\s+(?=\S))?)[^\s"',]+/gi,
    `$1${MASK}`,
  ],
];

/** Only the program of a command line, as its arguments may hold credentials. */
function programOf(command: string): string {
  const first = /^[\s[("']*([^\s"',]+)/.exec(command)?.[1] ?? "";
  // `NAME=value program` starts with a value.
  return first === "" || first.includes("=") ? "a command" : first;
}

/** What `text` says with no credentials in it, nor the arguments of a command Node or Python says failed. */
function published(text: string): string {
  const named = scrub(text)
    .replace(
      /\b(Command failed(?: with [^:\n]*)?: )((?:.*\\\n)*.*)/g,
      (_all, said: string, command: string) => said + programOf(command),
    )
    .replace(
      /\bCommand (['"[][^]*?) (returned non-zero exit status|died with|timed out after)\b/g,
      (_all, command: string, how: string) => `Command '${programOf(command)}' ${how}`,
    )
    // What `set -x` prints of each command.
    .replace(/^(\++ )(.*)$/gm, (_all, plus: string, command: string) => plus + programOf(command));
  return CREDENTIALS.reduce((out, [pattern, mask]) => out.replace(pattern, mask), named);
}

const clip = (line: string): string => (line.length > LINE_MAX ? `${line.slice(0, LINE_MAX)}…` : line);

/** The lines of the error that ended the script, oldest first. */
function lastError(lines: readonly string[]): string[] {
  let end = lines.length - 1;
  while (end > 0 && AFTER_MESSAGE.test(lines[end]!)) end -= 1;
  const after = lines.slice(end + 1);
  const stack = after.findIndex((line) => STACK_LINE.test(line));
  if (stack >= 0) {
    // Back to the code that threw, as all below it is the error's. Without it a line above may be another's, so only the
    // error's own first line tells.
    const from = lines.slice(0, end).findLastIndex((line) => CARET.test(line) || STACK_LINE.test(line)) + 1;
    const head =
      from > 0 && CARET.test(lines[from - 1]!)
        ? from
        : lines.findLastIndex((line, i) => i >= from && i <= end && ERROR_HEAD.test(line));
    const message =
      head >= 0 ? lines.slice(head, end + 1) : [after.slice(0, stack).findLast((line) => line !== "") ?? lines[end]!];
    const cause = after.map((line) => /^\s+\[cause\]: (.+?)(?: \{)?$/.exec(line)?.[1]).find(Boolean);
    return cause ? [...message, `Caused by: ${cause}`] : message;
  }
  let start = lines.length - 1;
  while (start > 0 && (GOES_ON.test(lines[start]!) || LOCK_ADVICE.test(lines[start]!))) start -= 1;
  return lines.slice(start);
}

/** What a failed check said was wrong, in a few lines; null when it said nothing. */
export function checkReason(stderr: string): string | null {
  const plain = stripVTControlCharacters(stderr)
    .replace(/\r\n?/g, "\n")
    // An error nobody caught at a module's top level is printed in brackets.
    .replace(/^\[([\w$.]*Error\b.*)\](?: \{)?$/gm, "$1");
  const lines = published(plain)
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => !/^Node\.js v\d/.test(line));
  while (lines.at(-1) === "") lines.pop();
  if (lines.length === 0) return null;
  const said = lastError(lines).filter((line) => line !== "" && !LOCK_ADVICE.test(line));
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

import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";

// A condensed view of a Claude Code transcript (`<claudeDir>/projects/<folder>/<id>.jsonl`), for an agent auditing how a
// task went: what was asked, what the agent concluded, which tools it ran and where it went wrong. The format isn't
// documented, so anything unexpected is skipped rather than guessed at.

/** The most characters one page of entries holds, so a long session is read in pages. */
export const PAGE_CHARS = 20_000;
const USER_CHARS = 1500;
const ASSISTANT_CHARS = 2000;
const TARGET_CHARS = 160;
const ERROR_CHARS = 300;

const REDACTED = "[redacted]";

/** Words in a name that say its value is a secret. */
const SECRET_NAME =
  /token|secret|passw(?:or)?d|pwd|api[_-]?key|access[_-]?key|private[_-]?key|credential|authorization/i;
/** Names SECRET_NAME matches that hold no secret: the shell's working directories. */
const NOT_SECRET_NAME = /^(?:old)?pwd$/i;
/**
 * A name, then `=` or `:`, then a value: quoted, when it may hold spaces, or bare. The lookbehind starts it only where
 * a name starts. The groups are the name, a double- or single-quoted value, then a bare value's quote and the value.
 */
const NAMED_VALUE = /(?<![\w.-])([\w.-]+["']?\s*[:=]\s*)(?:"([^"\n]{6,})"|'([^'\n]{6,})'|(["']?)([^\s"',;&]{6,}))/g;
/** A flag whose name holds a secret word, then a space and its value: `--password …`. Groups as in NAMED_VALUE. */
const SECRET_FLAG = new RegExp(
  `(?<!\\S)(--?[\\w-]*(?:${SECRET_NAME.source})[\\w-]*\\s+)(?:"([^"\\n]{6,})"|'([^'\\n]{6,})'|()([^\\s"'-][^\\s"']{5,}))`,
  "gi",
);

/** A secret word with the rest of its name and the separator, inside a value. */
const NAMED_IN_VALUE = new RegExp(`(?:${SECRET_NAME.source})[\\w.-]*[:=]`, "i");

const TYPE_NAME = /^(?:string|number|boolean|bigint|symbol|object|unknown|any|never|null|undefined|void)$/;

/**
 * Whether a value beside a secret name is code or config rather than the secret. Always kept: a path
 * (`./config/dev.txt`), a reference to a variable (`$API_TOKEN`), a number (`totalTokens: 154321`), a type
 * (`secretsManager: SecretsClient`) and a call (`getToken(x)`). Another name, a camelCase word or a dotted one
 * (`config.apiKeyName`), is kept only when `asCode` says the name is written as code: a short passphrase looks the
 * same. A quoted value is a literal, so only a path or a reference passes there. Whatever passes is still checked
 * for a secret's shape.
 */
function isNotSecret(value: string, quoted: boolean, asCode: boolean): boolean {
  if (/^(?:~|\.{1,2})?\/|^[A-Za-z]:[\\/]/.test(value) || /^\$\{?[A-Za-z_]\w*\}?$/.test(value)) return true;
  if (quoted) return false;
  if (/^\d+(?:\.\d+)?$/.test(value)) return true;
  const isType = (part: string) => TYPE_NAME.test(part) || /^[A-Z][A-Za-z]*[a-z][A-Za-z]*(?:<.*>)?$/.test(part);
  if (value.replace(/\[\]/g, "").split("|").every(isType)) return true;
  if (/^[A-Za-z_$][\w$.]*\(/.test(value)) return true;
  if (!asCode) return false;
  return /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(value) || /^[a-z]+(?:[A-Z][a-z]*)+$/.test(value);
}

/**
 * Whether a name with its separator reads as code (`apiKey = `, `token: `) rather than a flag (`--token `), an env
 * name in capitals (`API_TOKEN=`, `DB_PASSWORD: `) or a shell assignment with no spaces (`token=`), where a bare
 * word is as likely to be the secret itself.
 */
const writtenAsCode = (name: string) =>
  !name.startsWith("-") && !/^[A-Z][A-Z\d_]*["']?\s*[:=]/.test(name) && !/^[\w.-]+["']?=$/.test(name);

/**
 * The value redacted when its name says it is a secret, or from a secret name inside it on (`--set=token=…`). Not
 * recursive: a value like `a=a=a=…` would nest as deep as it is long. A quoted value with spaces is prose, so it is
 * only looked inside when it has none.
 */
function redactNamed(match: string, name: string, double?: string, single?: string, quote = "", bare = ""): string {
  const quoted = double ?? single;
  const value = quoted ?? bare;
  const open = double !== undefined ? '"' : single !== undefined ? "'" : quote;
  const close = quoted === undefined ? "" : open;
  if (SECRET_NAME.test(name) && !NOT_SECRET_NAME.test(/^[\w.-]+/.exec(name)?.[0] ?? "")) {
    return isNotSecret(value, quoted !== undefined, writtenAsCode(name)) ? match : `${name}${open}${REDACTED}${close}`;
  }
  if (quoted !== undefined && /\s/.test(quoted)) return match;
  const inner = NAMED_IN_VALUE.exec(value);
  if (!inner) return match;
  const end = inner.index + inner[0].length;
  return value.length - end >= 6 ? `${name}${open}${value.slice(0, end)}${REDACTED}${close}` : match;
}

const hasAllKinds = (s: string) => /[a-z]/.test(s) && /[A-Z]/.test(s) && /\d/.test(s);
const countOf = (s: string, kind: RegExp) => s.match(kind)?.length ?? 0;

/**
 * Whether a run without `+` or `/` reads as random rather than as words. Words (`handleOAuth2Callback`, the dashed
 * name of a project folder) split into pieces at `-` and `_`, and into words at each change of case or digit, and
 * those words are longer than the two or so characters random letters and digits give.
 */
function looksRandom(run: string): boolean {
  return run.split(/[-_]/).some((piece) => {
    if (piece.length < 16 || !hasAllKinds(piece)) return false;
    const words = piece.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+/g) ?? [];
    return piece.length / Math.max(1, words.length) < 3;
  });
}

/**
 * Whether a long run looks like a key: random mixed-case letters and digits (lower-case hex, a commit, is left alone).
 * Standard base64 has `+` and `/` in it, and so does a path, so such a run counts when a part of it is a key on its
 * own, or when it is dense in all three kinds as random base64 is and has a `+`, `=` padding or a long part.
 */
function looksLikeKey(run: string): boolean {
  const parts = run.replace(/=+$/, "").split(/[+/]/);
  if (parts.length === 1) return looksRandom(run);
  if (parts.some((part) => part.length >= 32 && looksRandom(part))) return true;
  const dense = countOf(run, /\d/g) >= 3 && countOf(run, /[A-Z]/g) >= 3 && countOf(run, /[a-z]/g) >= 3;
  return dense && (run.includes("+") || run.endsWith("=") || parts.some((part) => part.length >= 20));
}

/**
 * The folders temp files are made in: Linux, macOS and Windows written with `/`. macOS's is `/var/folders/xy/<id>/T`,
 * the id 30 characters that end in `0000g` and a letter (`7g0q0lzd3j5gb0wpvfrlbcn40000gn`): no key is that shape.
 */
const TEMP_ROOT =
  /^(?:\/(?:tmp|var\/tmp)\/|(?:\/private)?\/var\/folders\/[a-z\d_]{2}\/[a-z\d_]{24}0000g[a-z]\/T\/|[A-Za-z]:\/(?:Users\/([^/]{1,20})\/AppData\/Local\/Temp|Windows\/Temp)\/)/;
/** How long a temp path may be, from its root to the end of the run. A longer one is redacted as before. */
const LONGEST_PATH = 1024;
/** What a path written beside a run can hold: the run's own characters and `.`, `~` and a drive's `:`. */
const PATH_CHAR = /[\w.~+/:-]/;
/**
 * A word in a folder's name: up to 3 letters (`t`, `ops`, `pr`), or a longer one that reads as a word, with a vowel
 * and no 5 consonants in a row (`aboard`, `scratchpad`), then at most 4 digits (`w10`, `pr318`). Random lower-case
 * letters, which a key's pieces can be, rarely read as one. The patterns below each test one piece of a name, never a
 * whole name with its pieces repeated: alternatives that overlap, repeated in one pattern, backtrack exponentially.
 */
const WORD = /^(?:[a-z]{1,3}|(?=[a-z]*[aeiouy])(?![a-z]*[b-df-hj-np-tv-xz]{5})[a-z]+)\d{0,4}$/;
/** A number or hex piece of a name: at most 16 characters, as a longer one may be a hex key. */
const SHORT_HEX = /^[\da-f]{1,16}$/;
/** The random end mkdtemp adds to a name, and mktemp's whole name (`tmp.Ab3dEf9GhK`). */
const MKDTEMP_END = /^[A-Za-z\d]{6}$/;
const MKTEMP_NAME = /^tmp\.[A-Za-z\d]{8,10}$/;
/** A Windows user's folder, at most 20 characters as Windows allows: a name (`alex`) or its 8.3 form (`RUNNER~1`). */
const SHORT_USER = /^[A-Z\d]{1,6}~\d$/;

/** A name with no capitals, in pieces that are words, numbers or hex: `aboard-t3-8d4efc7d`, a uuid, `w10`. */
const isPlainName = (name: string) =>
  name.split(/[-._~]/).every((piece) => piece === "" || WORD.test(piece) || SHORT_HEX.test(piece));

/**
 * A name as Node's mkdtemp makes it, words then `-` and exactly 6 random characters (`aboard-folder-ops-Xy7Pq2`), or
 * as mktemp does.
 */
function isMadeName(name: string): boolean {
  if (MKTEMP_NAME.test(name)) return true;
  const dash = name.lastIndexOf("-");
  if (dash <= 0 || !MKDTEMP_END.test(name.slice(dash + 1))) return false;
  return name
    .slice(0, dash)
    .split("-")
    .every((piece) => WORD.test(piece));
}

const isUserName = (name: string) => SHORT_USER.test(name) || WORD.test(name.replace(/^[A-Z]/, ""));

/**
 * Whether a long run is part of a path in a temp folder whose names hold nothing like a key: the key check would take
 * the whole path for one when a folder's random characters have capitals (`/tmp/aboard-ops-Xy7Pq2/nope`). Only a
 * path that starts at a temp root counts, so a link (`https://host/tmp/…`) never does; a Windows user's folder in the
 * root must be a user's name, and every name after the root a plain name or a made one. A key's `+` or `=` rules the
 * run out too. `redactSweep.test.ts` checks this lets no generated key through that was redacted before, keys in temp
 * paths included.
 */
function inTempPath(run: string, offset: number, text: string): boolean {
  if (/[+=]/.test(run)) return false;
  let start = offset;
  while (start > 0 && PATH_CHAR.test(text[start - 1]!)) {
    // Each key-like run looks back: a line of thousands of them would look back over the whole line for each.
    if (offset - start >= LONGEST_PATH) return false;
    start--;
  }
  const path = text.slice(start, offset + run.length);
  if (path.length > LONGEST_PATH) return false;
  const root = TEMP_ROOT.exec(path);
  if (!root || (root[1] !== undefined && !isUserName(root[1]))) return false;
  return path
    .slice(root[0].length)
    .split("/")
    .every((name) => isPlainName(name) || isMadeName(name));
}

/** Secrets by their shape. A transcript holds whatever the agent read, and a gateway may kill a session that echoes one. */
const SECRET_PATTERNS: Array<[RegExp, string | ((match: string, ...groups: string[]) => string)]> = [
  // A PEM or PGP key block, to its end line or the end of the text. `[ ]` keeps the literal header out of this file.
  [
    /-{5}BEGIN [A-Z ]*PRIVATE[ ]KEY(?:[ ]BLOCK)?-{5}[\s\S]*?(?:-{5}END [A-Z ]*PRIVATE[ ]KEY(?:[ ]BLOCK)?-{5}|$)/g,
    REDACTED,
  ],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, `Bearer ${REDACTED}`],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, REDACTED],
  [/\bsk-[A-Za-z0-9_-]{16,}/g, REDACTED],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, REDACTED],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, REDACTED],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, REDACTED],
  [/\bnpm_[A-Za-z0-9]{30,}/g, REDACTED],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, REDACTED],
  [/\bAIza[A-Za-z0-9_-]{30,}/g, REDACTED],
  // A user and password before the `@` of a URL: the whole user part goes.
  [/:\/\/[^\s/:@]+:[^\s/@]+@/g, `://${REDACTED}@`],
  // An Authorization header, with any scheme word before its value: `Authorization: Basic …`.
  [/\b(authorization["']?\s*[:=]\s*["']?)(?:[A-Za-z]+\s+)?[^\s"',;&]{6,}/gi, `$1${REDACTED}`],
  // A name that says it holds a secret, then its value: `API_TOKEN=…`, `"apiKey": "…"`, `pair#token=…`, and with
  // more around the word, `PGPASSWORD=…` or `AWS_SECRET_ACCESS_KEY=…`.
  [NAMED_VALUE, redactNamed],
  [SECRET_FLAG, redactNamed],
  // A user and password after curl's `-u` or `--user`: the password goes.
  [/((?<!\S)(?:-u|--user)(?:\s+|=)["']?[^\s:"'@]+:)[^\s"']+/g, `$1${REDACTED}`],
  // A pairing code or link is a credential: "pairing code: ABCD1234EFGH".
  [/\b(pair(?:ing)?[ _-]?(?:code|link|token)\W{0,4})[A-Za-z0-9#=_-]{8,}/gi, `$1${REDACTED}`],
];

/**
 * Long runs of letters and digits, such as keys: see looksLikeKey, and inTempPath for the paths kept whole. Last, after
 * SECRET_PATTERNS. The lookbehind starts a match only where a run starts, so a long run is scanned once.
 */
const LONG_RUN = /(?<![\w+/-])[\w+/-]{32,}={0,2}/g;

/** The text with anything shaped like a secret replaced. */
export function redact(text: string): string {
  let out = text;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = typeof replacement === "string" ? out.replace(pattern, replacement) : out.replace(pattern, replacement);
  }
  return out.replace(LONG_RUN, (run: string, offset: number, whole: string) =>
    looksLikeKey(run) && !inTempPath(run, offset, whole) ? REDACTED : run,
  );
}

/** How much a text cut with no space near the cut loses from its end: more than any key is long. */
const CUT_TAIL = 200;

/**
 * Cut to a generous bound, then redacted, then on one line and cut to `max`. Redacting before the last cut means a
 * secret the limit cuts can't leave its start behind, and the first cut keeps a huge tool output from being scanned
 * whole. A secret the first cut splits is the last run of non-space characters, so that run goes too, or when it is
 * long (a minified line), its last CUT_TAIL characters.
 */
function oneLine(text: string, max: number): string {
  const bound = max * 4;
  const cut = text.length > bound;
  let line = redact(cut ? text.slice(0, bound) : text);
  if (cut) {
    let end = line.length;
    const floor = Math.max(0, end - CUT_TAIL);
    while (end > floor && !/\s/.test(line[end - 1] ?? " ")) end--;
    line = line.slice(0, end);
  }
  line = line.replace(/\s+/g, " ").trim();
  return cut || line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export interface TranscriptStats {
  /** Prompts the user (or the board, for a headless run) gave. */
  turns: number;
  toolCalls: number;
  errors: number;
  denials: number;
  /** A call repeated right after it failed, and API errors Claude Code retried. */
  retries: number;
  interruptions: number;
  startedAt: string | null;
  endedAt: string | null;
  durationMs: number | null;
}

export interface CondensedTranscript {
  /** One line per event, in order. */
  entries: string[];
  stats: TranscriptStats;
}

/** What a tool call was about, for its one line: the file, command, pattern or the like. */
const TARGET_KEYS = [
  "file_path",
  "path",
  "notebook_path",
  "command",
  "pattern",
  "url",
  "query",
  "skill",
  "task",
  "description",
  "to",
  "name",
];

function targetOf(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const fields = input as Record<string, unknown>;
  for (const key of TARGET_KEYS) {
    const value = fields[key];
    if (typeof value === "string" && value.trim()) return oneLine(value, TARGET_CHARS);
  }
  const first = Object.values(fields).find((v): v is string => typeof v === "string" && v.trim() !== "");
  return first ? oneLine(first, TARGET_CHARS) : "";
}

const DENIED_TEXT =
  /^(?:the user (?:doesn't|does not) want to proceed|permission (?:to use .+ )?(?:has been )?denied|the user rejected)/i;
const INTERRUPTED_TEXT = /^\[Request interrupted by user/;
const COMPACTED_TEXT = /^This session is being continued from a previous conversation/;
// A slash command the user ran comes as tags, and its output as more tags.
const COMMAND_NAME = /<command-name>([^<]*)<\/command-name>/;
const COMMAND_ARGS = /<command-args>([^<]*)<\/command-args>/;
const COMMAND_OUTPUT = /^<local-command-(?:stdout|stderr|caveat)>/;

interface Block {
  type?: string;
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  is_error?: boolean;
  content?: unknown;
}

const blocksOf = (content: unknown): Block[] =>
  typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? (content as Block[]) : [];

function textOfResult(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return (content as Block[])
    .map((b) => (typeof b.text === "string" ? b.text : ""))
    .filter(Boolean)
    .join(" ");
}

interface Entry {
  type?: string;
  timestamp?: string;
  isSidechain?: boolean;
  isMeta?: boolean;
  isApiErrorMessage?: boolean;
  isCompactSummary?: boolean;
  message?: { content?: unknown };
  permissionDecision?: { decision?: string };
}

/** Condenses a transcript's lines. Reads them one at a time, so a very large file isn't held in memory. */
export async function condenseTranscript(lines: AsyncIterable<string>): Promise<CondensedTranscript> {
  const entries: string[] = [];
  const stats: TranscriptStats = {
    turns: 0,
    toolCalls: 0,
    errors: 0,
    denials: 0,
    retries: 0,
    interruptions: 0,
    startedAt: null,
    endedAt: null,
    durationMs: null,
  };
  const calls = new Map<string, { name: string; target: string }>();
  // The assistant's last text since the user last spoke: the turn's final answer once the next prompt (or the end) comes.
  let pending = "";
  let lastFailed: string | null = null;
  // The denial just logged, taken back if an interruption follows before the assistant speaks again.
  let lastDenial: { index: number; call: string } | null = null;

  const flush = () => {
    if (pending) entries.push(`[assistant] ${oneLine(pending, ASSISTANT_CHARS)}`);
    pending = "";
  };

  for await (const line of lines) {
    if (!line.trim()) continue;
    let entry: Entry;
    try {
      entry = JSON.parse(line) as Entry;
    } catch {
      // A line being written right now.
      continue;
    }
    if (entry.isSidechain || (entry.type !== "user" && entry.type !== "assistant")) continue;
    if (entry.timestamp) {
      stats.startedAt ??= entry.timestamp;
      stats.endedAt = entry.timestamp;
    }

    if (entry.type === "assistant") {
      lastDenial = null;
      for (const block of blocksOf(entry.message?.content)) {
        if (block.type === "text" && block.text?.trim()) {
          if (entry.isApiErrorMessage) {
            stats.retries++;
            entries.push(`[retry] API error: ${oneLine(block.text, ERROR_CHARS)}`);
          } else pending = block.text;
        } else if (block.type === "tool_use" && block.name) {
          const target = targetOf(block.input);
          const key = `${block.name} ${target}`;
          const retry = key === lastFailed;
          if (retry) stats.retries++;
          lastFailed = null;
          stats.toolCalls++;
          if (block.id) calls.set(block.id, { name: block.name, target });
          entries.push(`[tool] ${key.trim()}${retry ? " (retry)" : ""}`);
        }
      }
      continue;
    }

    const content = blocksOf(entry.message?.content);
    let prompt = "";
    for (const block of content) {
      if (block.type === "tool_result") {
        if (!block.is_error) continue;
        const call = (block.tool_use_id && calls.get(block.tool_use_id)) || { name: "tool", target: "" };
        const message = textOfResult(block.content);
        const decision = entry.permissionDecision?.decision;
        const denied = (decision !== undefined && decision !== "accept") || DENIED_TEXT.test(message.trim());
        if (denied) {
          stats.denials++;
          lastDenial = { index: entries.length, call: `${call.name} ${call.target}`.trim() };
        } else stats.errors++;
        lastFailed = `${call.name} ${call.target}`;
        entries.push(
          denied
            ? `[denied] ${`${call.name} ${call.target}`.trim()}`
            : `[error] ${call.name}: ${oneLine(message, ERROR_CHARS)}`,
        );
      } else if (block.type === "text" && block.text && !block.text.startsWith("<system-reminder>")) {
        prompt += `${prompt ? "\n" : ""}${block.text}`;
      }
    }
    if (!prompt.trim() || entry.isMeta) continue;
    const said = prompt.trim();
    // What a slash command the user ran printed (`/cost`, `/model`): not something they said.
    if (COMMAND_OUTPUT.test(said)) continue;
    flush();
    if (INTERRUPTED_TEXT.test(said)) {
      stats.interruptions++;
      // Stopping Claude while a tool waits also rejects the tool: that is the interruption, not a denial.
      let at = "";
      if (lastDenial) {
        entries.splice(lastDenial.index, 1);
        stats.denials--;
        at = ` (at ${lastDenial.call})`;
      }
      lastDenial = null;
      entries.push(`[interrupted] ${oneLine(prompt, ERROR_CHARS)}${at}`);
      continue;
    }
    lastDenial = null;
    if (entry.isCompactSummary || COMPACTED_TEXT.test(said)) {
      entries.push("[compacted] The earlier conversation was summarised to free up context.");
      continue;
    }
    const command = COMMAND_NAME.exec(said);
    if (command) {
      const args = COMMAND_ARGS.exec(said)?.[1]?.trim();
      entries.push(`[command] ${oneLine(`${command[1] ?? ""}${args ? ` ${args}` : ""}`, USER_CHARS)}`);
      continue;
    }
    stats.turns++;
    entries.push(`[user #${stats.turns}] ${oneLine(prompt, USER_CHARS)}`);
  }
  flush();

  if (stats.startedAt && stats.endedAt) {
    const ms = Date.parse(stats.endedAt) - Date.parse(stats.startedAt);
    stats.durationMs = Number.isFinite(ms) && ms >= 0 ? ms : null;
  }
  return { entries, stats };
}

/** Condenses a transcript file. */
export function condenseTranscriptFile(path: string): Promise<CondensedTranscript> {
  const stream = createReadStream(path, { encoding: "utf8" });
  return condenseTranscript(createInterface({ input: stream, crlfDelay: Infinity }));
}

export interface TranscriptPage {
  /** The page's entries, from `offset`. */
  lines: string[];
  offset: number;
  total: number;
  /** Where the next page starts, or null at the end. */
  next: number | null;
}

/** As many whole entries from `offset` as fit in `maxChars`, and at least one; none when `offset` is past the end. */
export function pageEntries(entries: string[], offset: number, maxChars: number = PAGE_CHARS): TranscriptPage {
  const start = Math.max(0, Math.floor(offset));
  const lines: string[] = [];
  let size = 0;
  for (let i = start; i < entries.length; i++) {
    const line = entries[i] ?? "";
    if (lines.length > 0 && size + line.length + 1 > maxChars) break;
    lines.push(line);
    size += line.length + 1;
  }
  const end = start + lines.length;
  return { lines, offset: start, total: entries.length, next: end < entries.length ? end : null };
}

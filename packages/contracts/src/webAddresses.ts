/** A piece of plain text: words, or an http(s) address, which is shown as it is written. */
export interface TextPart {
  text: string;
  address: boolean;
}

// Only http and https: agents and other people write these texts.
const SCHEME = /(?<![\p{L}\p{N}])https?:\/\//giu;
// The characters that turn text around end an address, so that what is shown is what opens. So do the quotes and dashes
// of prose (\u00ab \u00bb \u2013 \u2014 \u2018-\u201f), which a real address has escaped.
const ENDS = /[\s<>"`\u00ab\u00bb\u2013\u2014\u2018-\u201f\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
/** A comma or semicolon with the next address right after it. */
const NEXT_ADDRESS = /^[,;]https?:\/\//i;
const OPENS: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
// What a sentence puts after an address. The escapes are the ellipsis and the full-width closing marks.
const SENTENCE_END = /[.,;:!?'"\u2026\u3001\u3002\u300d\u300f\u3011\uff01\uff09\uff0c\uff1a\uff1b\uff1f]/;
const WORD = /[\p{L}\p{N}]/u;
/** How far back emphasis around an address is looked for. */
const EMPHASIS_REACH = 500;

/** With a host written out, as the parser takes `https:///a` for the host `a`; and with no space, which it would escape. */
const WITH_HOST = /^https?:\/\/[\p{L}\p{N}[]\S*$/iu;

// Browsers and Node both have it, but this package is checked without the types of either.
declare const URL: new (value: string) => unknown;

/** Whether the whole value is one http(s) address with a host, which a browser on any device can be sent to. */
export function isWebAddress(value: string): boolean {
  if (!WITH_HOST.test(value)) return false;
  try {
    return !!new URL(value);
  } catch {
    // A port or an IP address that can't be, say.
    return false;
  }
}

/** Where the address whose host starts at `from` ends: at a character no address has, or the bracket it stands in. */
function addressEnd(text: string, from: number): number {
  const open: Record<string, number> = { "(": 0, "[": 0, "{": 0 };
  for (let i = from; i < text.length; i++) {
    const char = text[i]!;
    if (ENDS.test(char)) return i;
    if ((char === "," || char === ";") && NEXT_ADDRESS.test(text.slice(i, i + 9))) return i;
    if (char in open) open[char]!++;
    const opener = OPENS[char];
    // A bracket that closes one from before the address ends it; one of a pair inside it ("/Foo_(bar)") is part of it.
    if (opener && --open[opener]! < 0) return i;
  }
  return text.length;
}

/** How many of the Markdown marker `mark` stand open before an address: 2 in "**Mockup: ". */
function openEmphasis(before: string, mark: string): number {
  let open = 0;
  for (let i = before.indexOf(mark); i >= 0; i = before.indexOf(mark, i)) {
    let end = i;
    while (before[end] === mark) end++;
    const previous = before[i - 1] ?? " ";
    // The address itself follows the last one.
    const next = before[end] ?? "h";
    if (open > 0 && !/\s/.test(previous) && !WORD.test(next)) open = 0;
    else if (!WORD.test(previous) && !/\s/.test(next)) open = end - i;
    i = end;
  }
  return open;
}

/** The address without what stands after it: a full stop, or the end of the emphasis it is in. Any other `_` or `*` is its own. */
function withoutTail(address: string, before: string): string {
  let end = address.length;
  for (;;) {
    while (end > 0 && SENTENCE_END.test(address[end - 1]!)) end--;
    const mark = address[end - 1];
    if (mark !== "*" && mark !== "_" && mark !== "~") return address.slice(0, end);
    let run = 0;
    while (address[end - 1 - run] === mark) run++;
    const open = openEmphasis(before, mark);
    if (open === 0 || run < open) return address.slice(0, end);
    end -= open;
    before = before.replaceAll(mark, " ");
  }
}

/** Splits plain text at the http and https addresses in it. Joined together, the parts are the text again. */
export function splitWebAddresses(text: string): TextPart[] {
  const parts: TextPart[] = [];
  let at = 0;
  for (const match of text.matchAll(SCHEME)) {
    // One inside the address before it ("?to=https://…").
    if (match.index < at) continue;
    const line = text.lastIndexOf("\n", match.index) + 1;
    const before = text.slice(Math.max(line, match.index - EMPHASIS_REACH), match.index);
    const address = withoutTail(text.slice(match.index, addressEnd(text, match.index + match[0].length)), before);
    if (!isWebAddress(address)) continue;
    if (match.index > at) parts.push({ text: text.slice(at, match.index), address: false });
    parts.push({ text: address, address: true });
    at = match.index + address.length;
  }
  if (at < text.length) parts.push({ text: text.slice(at), address: false });
  return parts;
}

/** The http and https addresses in plain text, in order. */
export const webAddressesIn = (text: string): string[] =>
  splitWebAddresses(text).flatMap((part) => (part.address ? [part.text] : []));

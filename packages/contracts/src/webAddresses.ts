/** A piece of plain text: words, or an http(s) address, which is shown as it is written. */
export interface TextPart {
  text: string;
  address: boolean;
}

// Only http and https: agents and other people write these texts. The characters that turn text around end an address, so
// that what is shown is what opens. So do the quotes and dashes of prose (\u00ab \u00bb \u2013 \u2014 \u2018-\u201f), which a real address has escaped, and
// a comma or semicolon with the next address right after it.
const ADDRESS =
  /\bhttps?:\/\/(?:(?![,;]https?:\/\/)[^\s<>"`\u00ab\u00bb\u2013\u2014\u2018-\u201f\u200e\u200f\u202a-\u202e\u2066-\u2069])+/gi;
const HAS_HOST = /^https?:\/\/[\p{L}\p{N}[]/iu;
const OPENS: Record<string, string> = { ")": "(", "]": "[", "}": "{" };

/** The address without what the sentence put after it: a full stop, or the bracket the address stands in. */
function withoutTail(match: string): string {
  const open: Record<string, number> = { "(": 0, "[": 0, "{": 0 };
  let end = match.length;
  for (let i = 0; i < match.length; i++) {
    const char = match[i]!;
    if (char in open) open[char]!++;
    const opener = OPENS[char];
    // A bracket that closes one from before the address ends it; one of a pair inside it ("/Foo_(bar)") is part of it.
    if (opener && --open[opener]! < 0) {
      end = i;
      break;
    }
  }
  // The escapes are the ellipsis and the full-width closing marks, from the ideographic full stop to the bracket.
  return match
    .slice(0, end)
    .replace(/[.,;:!?'"*_~\u2026\u3001\u3002\u300d\u300f\u3011\uff01\uff09\uff0c\uff1a\uff1b\uff1f]+$/, "");
}

/** Splits plain text at the http and https addresses in it. Joined together, the parts are the text again. */
export function splitWebAddresses(text: string): TextPart[] {
  const parts: TextPart[] = [];
  let at = 0;
  for (const match of text.matchAll(ADDRESS)) {
    const address = withoutTail(match[0]);
    if (!HAS_HOST.test(address)) continue;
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

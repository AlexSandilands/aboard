/** What each character of a script is part of. An expression inside a string (`${x}`, `f"{x}"`, `"$(x)"`) is code. */
export type ScriptPart = "code" | "string" | "comment";

interface Quote {
  /** Where one starts, matched at that very place. */
  opens: RegExp;
  closes: string;
  escape?: string;
  /** What starts an expression in it, and the bracket that ends it. */
  hole?: { opens: string; closes: string; literal?: string };
  multiline?: boolean;
}

const PYTHON_HOLE = { opens: "{", closes: "}", literal: "{{" };
const python = (quote: string, multiline: boolean): Quote[] => [
  {
    opens: new RegExp(`(?<!\\w)(?:[ft]r?|r[ft])${quote}`, "iy"),
    closes: quote,
    escape: "\\",
    hole: PYTHON_HOLE,
    multiline,
  },
  { opens: new RegExp(quote, "y"), closes: quote, escape: "\\", multiline },
];

const QUOTES: Record<string, Quote[]> = {
  python: [...python('"""', true), ...python("'''", true), ...python('"', false), ...python("'", false)],
  node: [
    { opens: /"/y, closes: '"', escape: "\\" },
    { opens: /'/y, closes: "'", escape: "\\" },
    { opens: /`/y, closes: "`", escape: "\\", hole: { opens: "${", closes: "}" }, multiline: true },
  ],
  powershell: [
    { opens: /@"(?=[ \t]*\n)/y, closes: '\n"@', escape: "`", hole: { opens: "$(", closes: ")" }, multiline: true },
    { opens: /@'(?=[ \t]*\n)/y, closes: "\n'@", multiline: true },
    { opens: /"/y, closes: '"', escape: "`", hole: { opens: "$(", closes: ")" }, multiline: true },
    { opens: /'/y, closes: "'", multiline: true },
  ],
  sh: [
    { opens: /\$'/y, closes: "'", escape: "\\", multiline: true },
    { opens: /'/y, closes: "'", multiline: true },
    { opens: /"/y, closes: '"', escape: "\\", hole: { opens: "$(", closes: ")" }, multiline: true },
  ],
};
const COMMENTS: Record<string, RegExp> = {
  python: /#[^\n]*/y,
  node: /\/\/[^\n]*|\/\*[\s\S]*?\*\/|^#![^\n]*/y,
  powershell: /<#[\s\S]*?#>|(?<![^\s;(){}|])#[^\n]*/y,
  sh: /(?<![^\s;()&|])#[^\n]*/y,
};
/** A regular expression, whose quotes start no string. After a value the slash divides. */
const NODE_REGEX = /\/(?![*/])(?:\\[^\n]|\[(?:\\[^\n]|[^\]\\\n])*\]|[^/\\[\n])+\/[a-z]*/y;
const NODE_VALUE_BEFORE = /(?:[\w$)\]"'`]|\+\+|--)$/;
const NODE_WORD_BEFORE =
  /(?<![\w$.])(?:return|typeof|case|in|of|await|yield|void|delete|do|else|throw|new|instanceof)$/;
/** What a bracket follows that no value comes out of, so a slash after it starts a regular expression. */
const NODE_CONDITION_BEFORE = /(?<![\w$.])(?:if|while|for|with|for\s+await)$/;

const at = (pattern: RegExp, text: string, index: number): string | null => {
  pattern.lastIndex = index;
  return pattern.exec(text)?.[0] ?? null;
};

/** The parts of a script, or null for one this can't make out: a string that never ends, say. */
export function scriptParts(script: string, language: string): ScriptPart[] | null {
  const parts = Array.from<ScriptPart>({ length: script.length }).fill("code");
  const quotes = QUOTES[language];
  const comment = COMMENTS[language];
  if (!quotes || !comment) return null;
  const mark = (from: number, to: number, part: ScriptPart) => parts.fill(part, from, to);

  /** Both return where they end, or -1. `close` is the bracket that ends an expression in a string on one line. */
  const code = (from: number, close: string | null, multiline: boolean): number => {
    const open = close === "}" ? "{" : "(";
    let depth = 0;
    let i = from;
    const conditions: boolean[] = [];
    let afterCondition = false;
    while (i < script.length) {
      const char = script[i]!;
      const said = at(comment, script, i);
      if (said !== null) {
        if (!multiline) return -1;
        mark(i, i + said.length, "comment");
        i += said.length;
        continue;
      }
      if (language === "node" && char === "/") {
        const before = script.slice(Math.max(0, i - 200), i).trimEnd();
        const regex = at(NODE_REGEX, script, i);
        if (regex !== null) {
          const isValue = NODE_VALUE_BEFORE.test(before) && !NODE_WORD_BEFORE.test(before);
          if (!isValue || (before.endsWith(")") && afterCondition)) {
            mark(i, i + regex.length, "string");
            i += regex.length;
            continue;
          }
        }
      }
      const quote = quotes.find(({ opens }) => at(opens, script, i) !== null);
      if (quote) {
        const end = text(i, quote);
        if (end < 0) return -1;
        i = end;
        continue;
      }
      if (char === "\n" && !multiline) return -1;
      if ((language === "sh" && char === "\\") || (language === "powershell" && char === "`")) {
        i += 2;
        continue;
      }
      if (language === "node") {
        if (char === "(") {
          conditions.push(NODE_CONDITION_BEFORE.test(script.slice(Math.max(0, i - 50), i).trimEnd()));
        } else if (char === ")") afterCondition = conditions.pop() ?? false;
      }
      if (close !== null) {
        if (char === open) depth += 1;
        else if (char === close && depth === 0) return i;
        else if (char === close) depth -= 1;
      }
      i += 1;
    }
    return close === null ? i : -1;
  };
  const text = (from: number, quote: Quote): number => {
    const { closes, escape, hole, multiline = false } = quote;
    let i = from + at(quote.opens, script, from)!.length;
    let since = from;
    while (i < script.length) {
      if (escape !== undefined && script[i] === escape) i += 2;
      else if (script.startsWith(closes, i)) {
        mark(since, i + closes.length, "string");
        return i + closes.length;
      } else if (script[i] === "\n" && !multiline) return -1;
      else if (hole?.literal !== undefined && script.startsWith(hole.literal, i)) i += hole.literal.length;
      else if (hole && script.startsWith(hole.opens, i)) {
        mark(since, i + hole.opens.length, "string");
        const end = code(i + hole.opens.length, hole.closes, multiline);
        if (end < 0) return -1;
        since = end;
        i = end + 1;
      } else i += 1;
    }
    return -1;
  };
  return code(0, null, true) < 0 ? null : parts;
}

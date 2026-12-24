import { type ScriptPart, scriptParts } from "./scriptText.ts";

/**
 * How a script parses the JSON it gets on stdin into a name, in each language, as the whole of what it assigns: not
 * `project = json.load(sys.stdin)["project"]`.
 */
const PARSES_STDIN = [
  /(?<![\w.$])(\w+)\s*=\s*json\.(?:load\(\s*sys\.stdin(?:\.buffer)?|loads\(\s*sys\.stdin(?:\.buffer)?\.read\(\))\s*\)[ \t]*(?:;|#|$)/gm,
  /(?<![\w.$])(\w+)\s*=\s*JSON\.parse\(\s*(?:(?:require\(\s*["'](?:node:)?fs["']\s*\)|\w+)\.)?readFileSync\(\s*(?:0|["']\/dev\/stdin["']|process\.stdin\.fd)\s*(?:,[^()]*)?\)(?:\.toString\([^()]*\))?\s*\)[ \t]*(?:;|\/\/|$)/gm,
  /\$(\w+)\s*=\s*(?:\[Console\]::In\.ReadToEnd\(\)|\$input)\s*\|\s*(?:Out-String\s*\|\s*)?ConvertFrom-Json[ \t]*(?:;|#|$)/gim,
];

/** What is before a bracket that isn't a list of parameters, though a block follows it: `if (ctx) {`. */
const CONTROL = /(?<![\w$.])(?:if|elseif|while|until|for|foreach|switch|with)\s*$/i;
const DECLARES = /(?<![\w$.])(?:def|function\*?|catch|param)\b[^\n(]*$/i;

/**
 * Where some code gives names to what it takes apart or is passed: a function's parameters, in each way to write one, a
 * method's and a `catch`'s, and what is left of the `=` in `{ a, b } = c` and `(a, b) = c`, or of a loop's `of`.
 */
function bindings(code: string): Array<{ start: number; end: number }> {
  const opened: number[] = [];
  const found: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < code.length; i += 1) {
    const char = code[i]!;
    if ("([{".includes(char)) opened.push(i);
    const start = ")]}".includes(char) ? opened.pop() : undefined;
    if (start === undefined) continue;
    const after = code.slice(i + 1, i + 200);
    // `cache[ctx.id] = 1` and `f(x)` name nothing.
    const isPattern = /^\s*(?:=(?![=>])|(?:of|in)\b)/.test(after) && !/[\w$)\]]/.test(code[start - 1] ?? "");
    const before = code.slice(Math.max(0, start - 200), start);
    const isParameters =
      char === ")" &&
      (DECLARES.test(before) ||
        /^\s*(?::[^=;{}()\n]*)?=>/.test(after) ||
        (/^\s*(?::[^=;{}()\n]*)?\{/.test(after) && !CONTROL.test(before)));
    if (isPattern || isParameters) found.push({ start, end: i + 1 });
  }
  return found;
}

/** Whether `name` may be something else in a part of the code: assigned again, a loop's, a function's or an alias. */
function namedAgain(code: string, name: string, language: string): boolean {
  const assigned = new RegExp(`(?<![\\w.])${name}\\s*(?::[^=\\n]*?)?[|&?+*:]{0,2}=(?![=>])`, "gi");
  const declared = new RegExp(
    [
      `\\b${name}\\s+(?:in|of)\\b`,
      `\\b(?:as|import|class|function|def)\\s+${name}\\b`,
      `\\b${name}\\s*=>`,
      `\\blambda\\b[^:\\n]*\\b${name}\\b`,
      // `const { ctx } = other`, and `ctx, more = other`.
      `\\b(?:const|let|var)\\s*[{[][^=;]*\\b${name}\\b[^=;]*=`,
      `(?:^|[;\\n])[ \\t]*(?:[\\w*$(]+[ \\t]*,[ \\t]*)*[$(*]*${name}[ \\t]*,[^=\\n]*=(?!=)`,
      `\\bfor\\b[^\\n]*?(?<![\\w.])${name}\\b[^\\n]*?\\bin\\b`,
    ].join("|"),
    "i",
  );
  const named = new RegExp(`(?<![\\w.])${name}\\b`, "i");
  return (
    (code.match(assigned)?.length ?? 0) > 1 ||
    declared.test(code) ||
    // `Set-Variable ctx` and `-OutVariable ctx`.
    (language === "powershell" && new RegExp(`(?<![\\w$.])${name}(?![\\w.])`, "i").test(code)) ||
    bindings(code).some(({ start, end }) => named.test(code.slice(start, end)))
  );
}

/** A script, and what can be told of it to find what it reads off the JSON it is sent (customScriptContext). */
export interface ReadScript {
  text: string;
  language: string;
  /** What each character is part of, or null when that can't be told. */
  parts: ScriptPart[] | null;
  /** The script with all but its code blanked, or null with `parts`. */
  code: string | null;
  /** The names it has that JSON in and nothing else, `ctx` included only when it does. */
  contexts: ReadonlySet<string>;
}

export function readScript(text: string, language: string): ReadScript {
  const parts = scriptParts(text, language);
  if (!parts) return { text, language, parts, code: null, contexts: new Set() };
  const code = Array.from(parts, (part, i) => (part === "code" || text[i] === "\n" ? text[i] : " ")).join("");
  const names = PARSES_STDIN.flatMap((parses) =>
    [...text.matchAll(parses)].filter((found) => parts[found.index] === "code").map((found) => found[1]!),
  );
  const contexts = new Set(names.filter((name) => !namedAgain(code, name, language)));
  return { text, language, parts, code, contexts };
}

/**
 * The name whose member follows `before`: `ctx` for `ctx`, `ctx?` and `ctx?.`, but none for `config.ctx`. PowerShell's have
 * a `$`, without which it is a word, and no other language's here have one.
 */
function ownerOf(before: string, language: string): string | undefined {
  const [, sigil, name] = /(?<![\w.$])(\$?)(\w+)\s*(?:\?\.?)?$/.exec(before.slice(-200)) ?? [];
  return (sigil === "$") === (language === "powershell") ? name : undefined;
}

/**
 * Whether what is at `index` is plainly read off the script's context: in code, not in a string or a comment, and off a
 * name that holds nothing else. A shell reads no JSON itself, and what it hands to another language can't be told from
 * its own words.
 */
export const isContextRead = ({ text, language, parts, contexts }: ReadScript, index: number): boolean =>
  language !== "sh" && parts?.[index] === "code" && contexts.has(ownerOf(text.slice(0, index), language) ?? "");

/** `prod.vars.yml`: what follows `.vars` is a file's ending. */
const FILE_END =
  /^\.vars\.(?:ya?ml|json5?|env|ini|toml|cfg|conf|txt|sh|bash|ps1|py|js|ts|tf|tfvars|local|example|enc)(?![\w-])/i;

/** Whether the `.vars` at `index` can be in a file's name: with a file's ending, and where one can be written. */
export function isInFileName({ text, language, parts, contexts }: ReadScript, index: number): boolean {
  const before = text.slice(0, index);
  if (!FILE_END.test(text.slice(index, index + 40))) return false;
  if (language === "sh") return !contexts.has(ownerOf(before, language) ?? "");
  if (!parts || parts[index] !== "code") return parts !== null;
  // PowerShell takes a file's name as it is: `Get-Content prod.vars.yml`, but `$config.vars.env`.
  return language === "powershell" && /(?<![\w$])[\w./\\~:-]+$/.test(before);
}

/** The script with its comments blanked, which read nothing. A shell's stay: `#` may be in text it writes. */
export const withoutComments = ({ text, language, parts }: ReadScript): string =>
  !parts || language === "sh"
    ? text
    : Array.from(parts, (part, i) => (part === "comment" && text[i] !== "\n" ? " " : text[i])).join("");

/** Whether Node code takes `vars` out of an object by its name: `const { vars: { x } } = ctx`, or as a parameter. */
function takesVarsApart({ text, language, code }: ReadScript): boolean {
  if (language !== "node") return false;
  if (code === null) return /\{(?:[^{}]|\{[^{}]*\})*\bvars\b(?:[^{}]|\{[^{}]*\})*\}\s*=(?!=)/.test(text);
  const key = /[{,]\s*(?:\[\s*)?(?:["'`]vars["'`]|vars\b)\s*\]?\s*[,:=}]/;
  return bindings(code).some(({ start, end }) => key.test(text.slice(start, end)));
}

/** Whether what is at `index` is an argument of a `jq` command in a shell script, over continued lines too. */
function isInJqCommand({ text, parts }: ReadScript, index: number): boolean {
  let start = index;
  for (; start > 0; start -= 1) {
    const char = text[start - 1]!;
    if (parts && parts[start - 1] !== "code") continue;
    if ("|;&(".includes(char) || (char === "\n" && text[start - 2] !== "\\")) break;
  }
  return /\bjq\b/.test(text.slice(start, index));
}

/** Whether a jq filter reads `vars`: `.vars | .x`, `{vars}`, `."vars"`, or off a name of its own, `$data.vars`. */
function readsByJq(script: ReadScript, text: string): boolean {
  if (!/\bjq\b/.test(text)) return false;
  const { language, parts } = script;
  const isShell = language === "sh";
  const isText = (index: number) => !parts || parts[index] !== "code";
  const inFilter = (index: number) => isText(index) || (isShell && isInJqCommand(script, index));
  const somewhere = (filter: RegExp, isRead: (index: number, all: string) => boolean) =>
    [...text.matchAll(filter)].some((found) => isRead(found.index, found[0]));
  /** A shell fills in `"$name.vars"` itself, so what is there is no name of the filter's. */
  const isFilledIn = (index: number) => {
    if (!isShell || text[index - 1] === "\\") return false;
    let start = index;
    while (start > 0 && parts?.[start - 1] === "string") start -= 1;
    return text[start] !== "'";
  };
  return (
    somewhere(/(?<![\w)\]}/~.-])\.vars\b(?!\s*\()/g, inFilter) ||
    somewhere(/(?<!\$)\{(?:[^{}]*,)?\s*(?:\\?")?vars(?:\\?")?\s*(?=[,}:])/g, (index, all) => {
      // `{vars: 1}` makes one, and `. as {vars: $x}` takes it.
      const isMade = text[index + all.length] === ":" && !/\bas\s*$/.test(text.slice(Math.max(0, index - 20), index));
      return !isMade && inFilter(index);
    }) ||
    somewhere(/\bas\s*\{[^{}]*\$vars\b/g, inFilter) ||
    somewhere(/\.\s*(?:\[\s*)?\\?"vars\\?"/g, inFilter) ||
    somewhere(
      /\$\w+\s*\??\s*\.vars\b(?!\s*\()/g,
      (index, all) =>
        isText(index) &&
        !isFilledIn(index) &&
        (!FILE_END.test(text.slice(index + all.length - 5, index + all.length + 35)) || isInJqCommand(script, index)),
    ) ||
    // Off anything else, such as `input.vars` or `(.a).vars`, but not in the path of a file it is given.
    somewhere(/[\w)\]]\??\s*\.vars\b(?!\s*\()/g, (index, all) => {
      const at = index + all.length - 5;
      const owner = /[\w.$/~-]*$/.exec(text.slice(Math.max(0, at - 200), at))![0];
      if (!isShell || !parts || parts[index] !== "string" || !isInJqCommand(script, index)) return false;
      return !owner.includes("/") && !owner.startsWith("$") && !FILE_END.test(text.slice(at, at + 40));
    })
  );
}

/**
 * `vars` read other than as a member or an index: taken apart, by a jq filter, or by PowerShell
 * (`Select-Object -ExpandProperty vars`, `ForEach-Object vars`, `$x.'vars'`).
 */
export function readsOtherwise(script: ReadScript): boolean {
  const text = withoutComments(script);
  return (
    /-Exp\w*[ \t]+["']?vars\b/i.test(text) ||
    /\b(?:Select|ForEach)-Object[ \t]+(?:-\w+[ \t]+)*["']?vars\b/i.test(text) ||
    (script.language === "powershell" && /(?:\|\s*(?:select|foreach|%)[ \t]+["']?|\.\s*["'])vars\b/i.test(text)) ||
    takesVarsApart(script) ||
    readsByJq(script, text)
  );
}

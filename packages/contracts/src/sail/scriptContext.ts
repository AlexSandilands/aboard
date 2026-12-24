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

/** The lists of parameters in some code: a function's in each way to write one, a method's and a `catch`'s. */
function parameterLists(code: string): string[] {
  const opened: number[] = [];
  const lists: string[] = [];
  for (let i = 0; i < code.length; i += 1) {
    if (code[i] === "(") opened.push(i);
    const start = code[i] === ")" ? opened.pop() : undefined;
    if (start === undefined) continue;
    const before = code.slice(Math.max(0, start - 200), start);
    const isBlock = /^\s*(?::[^=;{}()\n]*)?\{/.test(code.slice(i + 1, i + 200)) && !CONTROL.test(before);
    if (isBlock || DECLARES.test(before) || /^\s*(?::[^=;{}()\n]*)?=>/.test(code.slice(i + 1, i + 200))) {
      lists.push(code.slice(start, i + 1));
    }
  }
  return lists;
}

/** Whether `name` may be something else in a part of the code: assigned again, a loop's, a function's or an alias. */
function namedAgain(code: string, name: string): boolean {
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
  return (
    (code.match(assigned)?.length ?? 0) > 1 ||
    declared.test(code) ||
    parameterLists(code).some((list) => new RegExp(`(?<![\\w.])${name}\\b`, "i").test(list))
  );
}

/** A script, and what can be told of it to find what it reads off the JSON it is sent (customScriptContext). */
export interface ReadScript {
  text: string;
  language: string;
  /** What each character is part of, or null when that can't be told. */
  parts: ScriptPart[] | null;
  /** The names it has that JSON in and nothing else, `ctx` included only when it does. */
  contexts: ReadonlySet<string>;
}

export function readScript(text: string, language: string): ReadScript {
  const parts = scriptParts(text, language);
  if (!parts) return { text, language, parts, contexts: new Set() };
  const code = Array.from(parts, (part, i) => (part === "code" || text[i] === "\n" ? text[i] : " ")).join("");
  const names = PARSES_STDIN.flatMap((parses) =>
    [...text.matchAll(parses)].filter((found) => parts[found.index] === "code").map((found) => found[1]!),
  );
  return { text, language, parts, contexts: new Set(names.filter((name) => !namedAgain(code, name))) };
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

/**
 * `vars` read other than as a member or an index: by a jq filter (`.vars | .x`, `{vars}`, `."vars"`) or by PowerShell
 * (`Select-Object -ExpandProperty vars`, `ForEach-Object vars`, `$x.'vars'`).
 */
export function readsByFilter(script: ReadScript): boolean {
  const text = withoutComments(script);
  const { parts } = script;
  if (
    /-Exp\w*[ \t]+["']?vars\b/i.test(text) ||
    /\b(?:Select|ForEach)-Object[ \t]+(?:-\w+[ \t]+)*["']?vars\b/i.test(text)
  ) {
    return true;
  }
  if (script.language === "powershell" && /(?:\|\s*(?:select|foreach|%)[ \t]+["']?|\.\s*["'])vars\b/i.test(text))
    return true;
  if (!/\bjq\b/.test(text)) return false;
  const inFilter = (index: number) =>
    !parts || parts[index] !== "code" || /\bjq\b[^|;&\n]*$/.test(text.slice(Math.max(0, index - 500), index));
  return [
    /(?<![\w)\]}/~.-])\.vars\b(?!\s*\()/g,
    /(?<!\$)\{(?:[^{}]*,)?\s*(?:\\?")?vars(?:\\?")?\s*(?=[,}])/g,
    /\.\s*(?:\[\s*)?\\?"vars\\?"/g,
  ].some((filter) => [...text.matchAll(filter)].some((found) => inFilter(found.index)));
}

/**
 * How a script parses the JSON it gets on stdin into a name, in each language, as the whole of what it assigns: not
 * `project = json.load(sys.stdin)["project"]`.
 */
const PARSES_STDIN = [
  /(?<![\w.])(\w+)\s*=\s*json\.(?:load\(\s*sys\.stdin(?:\.buffer)?|loads\(\s*sys\.stdin(?:\.buffer)?\.read\(\))\s*\)[ \t]*(?:;|#|$)/gm,
  /(?<![\w.])(\w+)\s*=\s*JSON\.parse\(\s*(?:(?:require\(\s*["'](?:node:)?fs["']\s*\)|\w+)\.)?readFileSync\(\s*(?:0|["']\/dev\/stdin["']|process\.stdin\.fd)\s*(?:,[^()]*)?\)(?:\.toString\([^()]*\))?\s*\)[ \t]*(?:;|\/\/|$)/gm,
  /(?<![\w.])(\w+)\s*=\s*(?:\[Console\]::In\.ReadToEnd\(\)|\$input)\s*\|\s*(?:Out-String\s*\|\s*)?ConvertFrom-Json[ \t]*(?:;|#|$)/gim,
];

/** Where `name` may be something else for part of the script: assigned again, a loop's, a function's or an alias. */
const namedAgain = (script: string, name: string): boolean =>
  (script.match(new RegExp(`(?<![\\w.])${name}\\s*=(?!=)`, "g"))?.length ?? 0) > 1 ||
  new RegExp(
    [
      `\\b${name}\\s+(?:in|of)\\b`,
      `\\bas\\s+${name}\\b`,
      `\\b${name}\\b[^()\\n]*\\)?\\s*=>`,
      `\\b(?:def|function|catch)\\b[^\\n(]*\\([^)]*\\b${name}\\b`,
      `\\blambda\\b[^:\\n]*\\b${name}\\b`,
    ].join("|"),
    "i",
  ).test(script);

/**
 * The names a script has its context (customScriptContext) in: `ctx`, as every script of ours calls it, and whatever else
 * it plainly parses stdin into. A name that may hold anything else isn't one.
 */
export function contextNames(script: string): ReadonlySet<string> {
  const names = PARSES_STDIN.flatMap((parses) => [...script.matchAll(parses)].map((found) => found[1]!));
  return new Set(["ctx", ...names.filter((name) => !namedAgain(script, name))]);
}

/** Whether what follows `before` is read off one of `names`: `ctx`, `ctx?` or `ctx?.`, but not `config.ctx`. */
export function isOffContext(before: string, names: ReadonlySet<string>): boolean {
  const name = /(?<![\w.])(\w+)\s*(?:\?\.?)?$/.exec(before.slice(-200))?.[1];
  return name !== undefined && names.has(name);
}

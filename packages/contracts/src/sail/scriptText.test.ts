import { describe, expect, it } from "vitest";
import { scriptParts } from "./scriptText.ts";

/** The script with its strings as `s` and its comments as `c`. */
const shown = (language: string, script: string) =>
  scriptParts(script, language)
    ?.map((part, i) => (part === "code" ? script[i] : part[0]))
    .join("") ?? null;

describe("scriptParts", () => {
  it.each([
    ["python", `a = 'x' # "`, "a = sss ccc"],
    ["python", `"""a\n"b" """ + r'\\'' + c`, "ssssssssssss + rssss + c"],
    ["python", `f"{{a}} {b['c']}" + d`, "sssssssssb[sss]ss + d"],
    ["node", "a / b / c; // d", "a / b / c; cccc"],
    ["node", `/["/]/.test(a) /* ' */`, "ssssss.test(a) ccccccc"],
    ["node", `if (a(b)) /"/.test(c); (d) / e / f`, "if (a(b)) sss.test(c); (d) / e / f"],
    ["node", "`a ${b(`c${d}`)} e` + f", "sssssb(ssssdss)ssss + f"],
    ["powershell", `"a $(b "c") $d" # e`, "sssssb ssssssss ccc"],
    ["powershell", `@"\n"a"\n"@ + b`, "sssssssss + b"],
    ["sh", `echo a#b '#' "$(c)" # d`, "echo a#b sss ssscss ccc"],
  ])("tells strings and comments from code, in %s: %s", (language, script, parts) => {
    expect(shown(language, script)).toBe(parts);
  });

  it.each([
    ["python", "print('a)"],
    ["python", `f"{a:#x}"`],
    ["node", "`${a"],
    ["ruby", "a"],
  ])("says so when it can't, in %s: %s", (language, script) => {
    expect(scriptParts(script, language)).toBeNull();
  });
});

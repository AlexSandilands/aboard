import { createRequire, syncBuiltinESMExports } from "node:module";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach } from "vitest";

// Vitest setup: no test may start the real `gh`, `ssh`, `claude`, `codex` or `agy`. Each reaches the network or the user's
// own logins: the runner's login checks once ran `gh auth status` and `ssh -T git@github.com` a few hundred times per
// `pnpm check`, which spent the account's GitHub rate limit and made the tests depend on who is signed in. Fake them
// through the integration overrides (src/test/harness.ts does by default). A fake CLI a test writes to a temp folder
// is allowed, and so is every other program (git, tar, node, sh).

const BLOCKED = new Set(["gh", "ssh", "claude", "codex", "agy"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash"]);

export interface RealProcessAttempt {
  program: string;
  args: readonly string[];
  stack: string;
}

interface GuardState {
  attempts: RealProcessAttempt[];
  allowed: boolean;
}

// The setup file runs again for every test file in a worker, while `node:child_process` is patched once per process.
const STATE = Symbol.for("test.noRealClis");
const scope = globalThis as typeof globalThis & { [STATE]?: GuardState };
const state: GuardState = (scope[STATE] ??= { attempts: [], allowed: false });

const tempRoots = (() => {
  const roots = [resolve(tmpdir())];
  try {
    roots.push(realpathSync(tmpdir()));
  } catch {
    // A temp folder that doesn't resolve leaves the plain path.
  }
  return roots;
})();

const normalized = (path: string) => (process.platform === "win32" ? path.toLowerCase() : path);

function underTemp(program: string): boolean {
  if (!isAbsolute(program)) return false;
  const path = normalized(resolve(program));
  return tempRoots.some((root) => path.startsWith(normalized(root.endsWith(sep) ? root : root + sep)));
}

/** The program's name without its folder or a Windows extension: `C:\x\claude.cmd` is `claude`. */
function programName(program: string): string {
  const base = program.replaceAll("\\", "/").split("/").pop() ?? "";
  return base.toLowerCase().replace(/\.(exe|cmd|bat)$/, "");
}

function isBlocked(program: string): boolean {
  return BLOCKED.has(programName(program)) && !underTemp(program);
}

/** The first word of a simple command, with its quotes taken off. */
function firstWord(text: string): { word: string; rest: string } {
  let i = 0;
  while (i < text.length && /\s/.test(text[i]!)) i++;
  let word = "";
  let quote: string | null = null;
  for (; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === quote) quote = null;
      else if (c === "\\" && quote === '"' && text[i + 1] === '"') word += text[++i];
      else word += c;
    } else if (c === '"' || c === "'") quote = c;
    else if (/\s/.test(c)) break;
    // A backslash stays: it is a Windows path's separator more often than a shell escape.
    else word += c;
  }
  return { word, rest: text.slice(i) };
}

/**
 * The programs a shell command line starts: the word in command position of each simple command, after `VAR=x`
 * prefixes and an `env` or `command`. Only that word is looked at, so an argument that names a CLI (`printf claude`,
 * a temp path) isn't taken for one. Indirection like `eval` or `xargs` isn't followed.
 */
export function shellPrograms(command: string): string[] {
  const programs: string[] = [];
  for (const part of command.split(/&&|\|\||[;|&\n`]|\$\(/)) {
    let rest = part.replace(/^[\s({!]+/, "");
    for (;;) {
      const { word, rest: after } = firstWord(rest);
      if (!word) break;
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word) || word === "env" || word === "command" || word === "exec") {
        rest = after;
        continue;
      }
      programs.push(word);
      break;
    }
  }
  return programs;
}

/** The command line a `cmd /c`, as cross-spawn writes it: the program in escaped quotes inside the quoted string. */
function cmdLine(args: readonly string[]): string {
  return args
    .join(" ")
    .replace(/^\s*"(.*)"\s*$/s, "$1")
    .replaceAll('\\"', '"')
    .replaceAll("^", "");
}

/** What a spawn would start, looking through `sh -c`, `cmd /c` and `shell: true`. */
export function programsOf(file: string, args: readonly string[] = [], shell = false): string[] {
  if (shell) return shellPrograms([file, ...args].join(" "));
  const name = programName(file);
  if (SHELLS.has(name)) {
    const at = args.findIndex((arg) => /^-[a-z]*c[a-z]*$/.test(arg));
    if (at >= 0 && args[at + 1] !== undefined) return [file, ...shellPrograms(args[at + 1]!)];
  }
  if (name === "cmd") {
    const at = args.findIndex((arg) => /^\/c$/i.test(arg));
    if (at >= 0) return [file, ...shellPrograms(cmdLine(args.slice(at + 1)))];
  }
  return [file];
}

/** Records and refuses a spawn that would start a blocked CLI. */
export function check(file: string, args: readonly string[] = [], shell = false): void {
  if (state.allowed) return;
  const blocked = programsOf(file, args, shell).find(isBlocked);
  if (!blocked) return;
  const stack = (new Error().stack ?? "").split("\n").slice(3, 9).join("\n");
  state.attempts.push({ program: blocked, args, stack });
  throw new Error(
    `Tests don't run the real \`${programName(blocked)}\` (${[file, ...args].join(" ")}): fake it through the integration overrides (src/test/noRealClis.ts).`,
  );
}

/**
 * Lets the current test start the real CLIs, until it ends. For a test that means to, which should be rare: they
 * reach the network and the developer's own logins.
 */
export function allowRealProcess(): void {
  state.allowed = true;
}

/** Throws for every blocked attempt since the last call, and forgets them. A spawn's own throw can be swallowed. */
export function failOnAttempts(when: string): void {
  state.allowed = false;
  const attempts = state.attempts.splice(0);
  if (attempts.length === 0) return;
  const list = attempts.map((a) => `- ${[a.program, ...a.args].join(" ")}\n${a.stack}`).join("\n");
  throw new Error(`${attempts.length} real CLI start(s) were refused ${when}:\n${list}`);
}

type Args = unknown[];
const argsOf = (value: unknown): readonly string[] => (Array.isArray(value) ? value.map(String) : []);
const optionsOf = (args: Args): { shell?: unknown } | undefined =>
  args.find((a): a is { shell?: unknown } => typeof a === "object" && a !== null && !Array.isArray(a));
/** `spawn(file, args?, options?)` and `execFile(file, args?, options?, callback?)`. */
const checkFile = (args: Args) => check(String(args[0]), argsOf(args[1]), Boolean(optionsOf(args.slice(1))?.shell));
/** `exec(command, ...)`: always a shell. */
const checkCommand = (args: Args) => check(String(args[0]), [], true);

function patch(): void {
  const cp = createRequire(import.meta.url)("node:child_process") as Record<string | symbol, unknown>;
  const PATCHED = Symbol.for("test.noRealClis.patched");
  if (cp[PATCHED]) return;
  const wrap = (name: string, checkArgs: (args: Args) => void) => {
    const original = cp[name] as ((...args: Args) => unknown) & { [promisify.custom]?: (...args: Args) => unknown };
    const wrapped = Object.assign(function (this: unknown, ...args: Args) {
      checkArgs(args);
      return original.apply(this, args);
    }, original);
    const custom = original[promisify.custom];
    if (custom) {
      Object.defineProperty(wrapped, promisify.custom, {
        value: (...args: Args) => {
          checkArgs(args);
          return custom(...args);
        },
      });
    }
    cp[name] = wrapped;
  };
  for (const name of ["spawn", "spawnSync", "execFile", "execFileSync"]) wrap(name, checkFile);
  for (const name of ["exec", "execSync"]) wrap(name, checkCommand);
  cp[PATCHED] = true;
  syncBuiltinESMExports();
}

patch();

afterEach(() => failOnAttempts("during this test"));
// Timers and pollers can start one between tests or after the last.
afterAll(() => failOnAttempts("after this file's tests"));

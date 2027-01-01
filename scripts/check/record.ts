import fs from "node:fs";
import { Session } from "node:inspector";
import { syncBuiltinESMExports } from "node:module";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect, inject } from "vitest";

// Vitest setup, only while the full run records the test map (recordSetup.ts): notes which functions of this repository
// each test file runs, and which files it reads. A child process's own code isn't seen.

interface Position {
  line: number;
  column: number;
}
export interface RawRecord {
  file: string;
  reads: string[];
  /** Per source file, where its functions are in the code that ran, both counted from 0. */
  functions: Record<string, { made: boolean; at: [Position, Position][] }>;
}

interface Script {
  path: string;
  /** Made by Vite, which runs its modules as functions. One that Node loads itself has the source's own lines. */
  made: boolean;
  lineStarts?: number[];
  positions: Map<string, [Position, Position]>;
}
interface Recorder {
  post: (method: string, params?: object) => unknown;
  scripts: Map<string, Script>;
  reads: Set<string>;
  write: typeof fs.writeFileSync;
}

const root = fileURLToPath(new URL("../../", import.meta.url));
const inRepo = (path: string): string | null => {
  const rel = relative(root, path);
  if (!rel || rel.startsWith("..") || /(?:^|[\\/])(?:node_modules|\.git|dist)(?:[\\/]|$)/.test(rel)) return null;
  return rel.split(sep).join("/");
};
const pathOf = (value: unknown): string | null => {
  if (value instanceof URL || (typeof value === "string" && value.startsWith("file:"))) return fileURLToPath(value);
  return typeof value === "string" ? value : null;
};

// Once per worker: this file runs again for each of its test files.
const KEY = Symbol.for("check.recorder");
const scope = globalThis as typeof globalThis & { [KEY]?: Recorder };
const recorder = (scope[KEY] ??= start());

function start(): Recorder {
  const session = new Session();
  session.connect();
  const post = (method: string, params: object = {}): unknown => {
    let answer: unknown;
    // With a session in the same thread the callback has run once `post` returns.
    session.post(method, params, (error, result) => {
      if (error) throw new Error(`${method}: ${JSON.stringify(error)}`);
      answer = result;
    });
    return answer;
  };
  const made: Recorder = { post, scripts: new Map(), reads: new Set(), write: fs.writeFileSync };

  session.on("Debugger.scriptParsed", ({ params }) => {
    const url = params.url.split("?")[0]!;
    // Node's own modules are `node:fs` and the like, and JSON is a script too.
    if (!/^(?:file:|\/|[A-Za-z]:[\\/])/.test(url) || !/\.[cm]?[jt]sx?$/.test(url)) return;
    const file = inRepo(pathOf(url)!);
    if (file) made.scripts.set(params.scriptId, { path: file, made: !params.isModule, positions: new Map() });
  });
  post("Debugger.enable");
  post("Debugger.setSkipAllPauses", { skip: true });
  post("Profiler.enable");
  post("Profiler.startPreciseCoverage", { callCount: true, detailed: false });

  const note = (value: unknown) => {
    const path = pathOf(value);
    const file = path && inRepo(path);
    if (file) made.reads.add(file);
  };
  const noting = (holder: object, name: string) => {
    const functions = holder as Record<string, (...args: unknown[]) => unknown>;
    const original = functions[name]!;
    functions[name] = function (this: unknown, ...args: unknown[]) {
      note(args[0]);
      return Reflect.apply(original, this, args);
    };
  };
  for (const name of ["readFileSync", "readFile", "createReadStream", "readdirSync", "readdir", "cpSync"])
    noting(fs, name);
  for (const name of ["readFile", "readdir", "cp", "open"]) noting(fs.promises, name);
  syncBuiltinESMExports();
  return made;
}

interface Coverage {
  result: { scriptId: string; functions: { ranges: { startOffset: number; endOffset: number; count: number }[] }[] }[];
}
const take = () => (recorder.post("Profiler.takePreciseCoverage") as Coverage).result;

function position(script: Script, scriptId: string, offset: number): Position {
  if (!script.lineStarts) {
    const source = recorder.post("Debugger.getScriptSource", { scriptId }) as { scriptSource: string };
    script.lineStarts = [0];
    for (let i = source.scriptSource.indexOf("\n"); i !== -1; i = source.scriptSource.indexOf("\n", i + 1)) {
      script.lineStarts.push(i + 1);
    }
  }
  const starts = script.lineStarts;
  let [low, high] = [0, starts.length - 1];
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (starts[middle]! <= offset) low = middle;
    else high = middle - 1;
  }
  return { line: low, column: offset - starts[low]! };
}

// What the worker did before this file began isn't this file's.
take();
recorder.reads.clear();
const testPath = expect.getState().testPath!;

afterAll(() => {
  const functions: RawRecord["functions"] = {};
  for (const { scriptId, functions: ran } of take()) {
    const script = recorder.scripts.get(scriptId);
    if (!script || /\.test\.tsx?$/.test(script.path)) continue;
    for (const { ranges } of ran) {
      const { startOffset, endOffset, count } = ranges[0]!;
      // The function around the whole module starts at its first characters.
      if (!count || startOffset < 5) continue;
      const key = `${startOffset}:${endOffset}`;
      let at = script.positions.get(key);
      if (!at) {
        at = [position(script, scriptId, startOffset), position(script, scriptId, endOffset - 1)];
        script.positions.set(key, at);
      }
      (functions[script.path] ??= { made: script.made, at: [] }).at.push(at);
    }
  }
  const file = inRepo(testPath)!;
  const record: RawRecord = { file, reads: [...recorder.reads], functions };
  recorder.write(join(inject("recordTo"), `${file.replaceAll("/", "__")}.json`), JSON.stringify(record));
});

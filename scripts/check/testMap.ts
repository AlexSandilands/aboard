import { brotliCompressSync, brotliDecompressSync } from "node:zlib";

/**
 * Which tests run which functions, recorded by the full run on main (docs/features/checks.md). `pnpm check` picks the
 * tests of a change from it.
 */
export interface TestMap {
  version: 1;
  /** The commit it was recorded at. Its line numbers are that commit's. */
  commit: string;
  /** ISO. */
  at: string;
  /** Every test file, and the seconds its tests took. The other lists name a test by its place here. */
  tests: { file: string; seconds: number }[];
  /** Per source file, its functions that a test ran: first line, last line, and the best tests for it, best first. */
  files: Record<string, { functions: [number, number, number[]][]; any: number[] }>;
  /** Files and folders of the repository that tests read as they run, and by which tests. */
  reads: Record<string, number[]>;
  /** The few tests that run the most of the server between them, for any change to it. */
  key: number[];
}

/** What one test file ran and read: what the recorder (record.ts) writes, with the lines of the sources. */
export interface Recorded {
  file: string;
  reads: string[];
  functions: Record<string, [number, number][]>;
}

/** Tests kept for a function: more than are ever picked, so that one deleted since leaves others. */
const KEEP = 12;
const KEY_TESTS = 20;
/** A test file this slow is picked for a function only when too few quick ones run it. */
export const SLOW_SECONDS = 6;

const folder = (path: string) => path.slice(0, path.lastIndexOf("/"));
const stem = (path: string) => path.slice(path.lastIndexOf("/") + 1).split(".")[0]!;

/** Whether `test` is the test file written for `source`: `x.test.ts` or `x.more.test.ts` beside `x.ts`. */
export const isOwnTest = (test: string, source: string) =>
  folder(test) === folder(source) && stem(test) === stem(source);

export function buildMap(
  recorded: Recorded[],
  seconds: Record<string, number>,
  { commit, at }: { commit: string; at: string },
): TestMap {
  const all = recorded.toSorted((a, b) => (a.file < b.file ? -1 : 1));
  const tests = all.map(({ file }) => ({ file, seconds: Math.round((seconds[file] ?? 0) * 100) / 100 }));
  /** How many functions a test file runs: the fewer, the more it is about each of them. */
  const breadth = all.map(({ functions }) => Object.values(functions).reduce((sum, list) => sum + list.length, 0));

  const ranBy = new Map<string, Map<string, number[]>>();
  const reads = new Map<string, number[]>();
  for (const [id, { functions, reads: paths }] of all.entries()) {
    for (const path of new Set(paths)) (reads.get(path) ?? reads.set(path, []).get(path)!).push(id);
    for (const [source, ranges] of Object.entries(functions)) {
      const known = ranBy.get(source) ?? ranBy.set(source, new Map()).get(source)!;
      for (const key of new Set(ranges.map((range) => range.join(":")))) {
        (known.get(key) ?? known.set(key, []).get(key)!).push(id);
      }
    }
  }

  const best = (source: string, ids: Iterable<number>): number[] => {
    const rank = (id: number) => [
      isOwnTest(tests[id]!.file, source) ? 0 : 1,
      tests[id]!.seconds >= SLOW_SECONDS ? 1 : 0,
      folder(tests[id]!.file) === folder(source) ? 0 : 1,
      breadth[id]!,
      id,
    ];
    return [...ids]
      .map((id) => ({ id, rank: rank(id) }))
      .sort((a, b) => {
        const first = a.rank.findIndex((value, i) => value !== b.rank[i]);
        return first === -1 ? 0 : a.rank[first]! - b.rank[first]!;
      })
      .slice(0, KEEP)
      .map(({ id }) => id);
  };

  const files: TestMap["files"] = {};
  for (const source of [...ranBy.keys()].sort()) {
    const functions = [...ranBy.get(source)!].map(([key, ids]): [number, number, number[]] => {
      const [start, end] = key.split(":").map(Number) as [number, number];
      return [start, end, best(source, ids)];
    });
    functions.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
    files[source] = { functions, any: best(source, new Set([...ranBy.get(source)!.values()].flat())) };
  }

  return {
    version: 1,
    commit,
    at,
    tests,
    files,
    reads: Object.fromEntries([...reads].sort(([a], [b]) => (a < b ? -1 : 1)).map(([p, ids]) => [p, best(p, ids)])),
    key: keyTests(all, tests),
  };
}

/** The server tests that run the most functions not run yet for their time, one after another. */
function keyTests(all: Recorded[], tests: TestMap["tests"]): number[] {
  const left = new Map(
    all.flatMap(({ file, functions }, id) =>
      file.startsWith("apps/server/")
        ? [[id, new Set(Object.entries(functions).flatMap(([f, list]) => list.map((range) => `${f}:${range[0]}`)))]]
        : [],
    ),
  );
  const key: number[] = [];
  while (key.length < KEY_TESTS && left.size > 0) {
    let top = -1;
    let value = 0;
    for (const [id, runs] of left) {
      // A file costs its start too, whatever its tests take.
      const worth = runs.size / (1 + tests[id]!.seconds);
      if (worth > value) [top, value] = [id, worth];
    }
    if (top === -1) break;
    const ran = left.get(top)!;
    key.push(top);
    left.delete(top);
    for (const runs of left.values()) for (const one of ran) runs.delete(one);
  }
  return key;
}

export const packMap = (map: TestMap): Buffer => brotliCompressSync(JSON.stringify(map));

export function unpackMap(packed: Buffer): TestMap {
  const map = JSON.parse(brotliDecompressSync(packed).toString("utf8")) as TestMap;
  // A newer full run may write another shape: then everything runs, rather than the wrong tests.
  if (map.version !== 1) throw new Error(`the test map has version ${String(map.version)}, this checkout reads 1`);
  return map;
}

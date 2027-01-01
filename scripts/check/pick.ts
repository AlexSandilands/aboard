import { type FileChange, type Hunk, shiftLine } from "./git.ts";
import { ALSO_RUN, KEY_TESTS_FOR, RUN_ALL, under } from "./rules.ts";
import { isOwnTest, SLOW_SECONDS, type TestMap } from "./testMap.ts";

export interface PickInput {
  map: TestMap;
  /** What the branch changes: from its base to the files as they are. */
  changes: FileChange[];
  /** From the map's commit to the base, and to the files as they are: these move line numbers only. */
  mapToBase: FileChange[];
  mapToNow: FileChange[];
  /** Every file there is now, and the text of one. */
  files: string[];
  read: (path: string) => string;
}

export interface Picked {
  /** Every test, and why, instead of a pick. */
  all?: string;
  /** Test file to why it runs. */
  tests: Map<string, string>;
}

/** Tests run for each changed function. */
const PER_FUNCTION = 6;
/** Tests run for a changed constant or schema, which is used in many places, and for a file read at runtime. */
const PER_NAME = 12;
/** Of those, how many may be slow: a wide test runs half the server, and says little about one function. */
const SLOW_ONES = 2;

export const isTest = (path: string) => /\.test\.tsx?$/.test(path);
/** What Vitest would take for a test by its own rules, and nothing here would: it must not be there at all. */
export const isUnseenTest = (path: string) => /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path) && !isTest(path);
const isCode = (path: string) => /\.(?:ts|tsx|mts|js|mjs|cjs)$/.test(path) && !path.endsWith(".d.ts");
const isProse = (path: string) => /\.(?:md|txt)$/.test(path);

/** Blank, or only a comment. */
const isQuiet = (line: string) => /^\s*(?:$|\/\/|\/\*|\*)/.test(line);
const TOP_LEVEL =
  /^(?:export )?(?:default )?(?:declare )?(?:abstract )?(?:async )?(?<kind>const|let|var|function\*?|class|enum|type|interface) (?<name>[\w$]+)/;

/**
 * The tests a change can affect. Each changed line is looked up in the map's commit: inside a function, the tests that
 * run that function; outside one, those that run the functions using the changed name. A change the map can't answer for
 * runs more rather than less.
 */
export function pick({ map, changes, mapToBase, mapToNow, files, read }: PickInput): Picked {
  for (const { path, oldPath } of changes) {
    const rule = RUN_ALL.find((place) => under(path, place) || (oldPath !== null && under(oldPath, place)));
    if (rule) return { all: `${path} changed`, tests: new Map() };
  }

  const present = new Set(files);
  const tests = new Map<string, string>();
  const add = (test: string, why: string) => {
    if (present.has(test) && !tests.has(test)) tests.set(test, why);
  };
  /** The best `count` of a list of the map's tests that are still there. */
  const addBest = (ids: number[], count: number, why: string) => {
    const there = ids.map((id) => map.tests[id]!).filter(({ file }) => present.has(file));
    const slow = new Set(there.filter(({ seconds }) => seconds >= SLOW_SECONDS).slice(SLOW_ONES));
    for (const { file } of there.filter((test) => !slow.has(test)).slice(0, count)) add(file, why);
  };

  const known = new Set(map.tests.map(({ file }) => file));
  const testFiles = files.filter(isTest);
  for (const file of testFiles) if (!known.has(file)) add(file, "is newer than the map of the tests");

  const toBase = new Map(mapToBase.filter((c) => c.oldPath !== null).map((c) => [c.path, c]));
  const toNow = new Map(mapToNow.filter((c) => c.oldPath !== null).map((c) => [c.path, c]));
  /** A file's functions in the map, and its line there, for a path and line of a later version. */
  const inMap = (later: Map<string, FileChange>, path: string) => {
    const change = later.get(path);
    const back = change ? change.hunks.map(reverse) : [];
    return { entry: map.files[change?.oldPath ?? path], line: (line: number) => shiftLine(back, line) };
  };

  /** Source files that run in tests, read once, to look names up in. */
  let sources: { path: string; lines: string[] }[] | undefined;
  const allSources = () =>
    (sources ??= files
      .filter((path) => isCode(path) && /^(?:apps|packages|scripts)\//.test(path))
      .map((path) => ({ path, lines: read(path).split("\n") })));

  /** The tests that name one of `names` themselves, then those running a function that does. */
  const addUsers = (names: Set<string>, why: string) => {
    const word = new RegExp(`(?<![\\w$])(?:${[...names].map((n) => n.replaceAll("$", "\\$")).join("|")})(?![\\w$])`);
    const direct: string[] = [];
    const ids = new Map<number, number>();
    for (const { path, lines } of allSources()) {
      const at = lines.flatMap((line, i) => (word.test(line) && !isQuiet(line) ? [i + 1] : []));
      if (at.length === 0) continue;
      if (isTest(path)) {
        direct.push(path);
        continue;
      }
      const { entry, line } = inMap(toNow, path);
      if (!entry) continue;
      const users = new Set(at.map((n) => innermost(entry.functions, line(n))));
      // Each using function gives its best tests first, so that a name used all over reaches many parts.
      for (const user of users)
        for (const [rank, id] of (user?.[2] ?? []).entries()) ids.set(id, Math.min(ids.get(id) ?? 99, rank));
    }
    const seconds = (file: string) => map.tests.find((t) => t.file === file)?.seconds ?? 0;
    for (const file of direct.sort((a, b) => seconds(a) - seconds(b)).slice(0, PER_NAME)) add(file, why);
    const ranked = [...ids]
      .map(([id, rank]) => ({ id, rank, took: map.tests[id]!.seconds }))
      .sort((a, b) => a.rank - b.rank || a.took - b.took);
    addBest(
      ranked.map(({ id }) => id),
      PER_NAME,
      why,
    );
  };

  for (const change of changes) {
    const { path, oldPath, deleted, hunks } = change;
    const places = [...new Set([path, oldPath ?? path])];
    if (isTest(path)) {
      add(path, "changed");
      continue;
    }

    for (const rule of ALSO_RUN) {
      if (!places.some((place) => rule.changed.some((own) => under(place, own)))) continue;
      for (const test of testFiles) if (rule.tests.some((place) => under(test, place))) add(test, `${path} changed`);
    }
    for (const test of testFiles)
      if (places.some((place) => isOwnTest(test, place))) add(test, `is the test of ${path}`);
    const readers = places.flatMap((place) => map.reads[place] ?? []);
    // A file that came or went changes what a test that lists its folder sees.
    if (deleted || oldPath !== path) {
      readers.push(...places.flatMap((place) => map.reads[place.slice(0, place.lastIndexOf("/"))] ?? []));
    }
    addBest([...new Set(readers)], PER_NAME, `reads ${path}`);

    if (!isCode(path)) {
      // A JSON or text file can be part of the code through an import, which is no read.
      if (!isProse(path) || readers.length > 0) {
        const name = path.slice(path.lastIndexOf("/") + 1);
        for (const source of allSources()) {
          if (isTest(source.path) || !source.lines.some((l) => l.includes(`/${name}`) && /\bfrom\b|import/.test(l)))
            continue;
          addBest(inMap(toNow, source.path).entry?.any ?? [], PER_FUNCTION, `${path} changed`);
        }
      }
      continue;
    }

    const before = inMap(toBase, oldPath ?? path);
    const names = new Set<string>();
    let whole = deleted || (oldPath !== path && oldPath !== null);
    let imports = false;
    let code = false;
    const now = deleted ? [] : read(path).split("\n");
    // A new file's functions are reached through the code that now calls them, but its names may be used already.
    if (oldPath === null) for (const line of now) addName(names, line);

    for (const hunk of oldPath === null ? [] : hunks) {
      if ([...hunk.removed, ...hunk.added].every(isQuiet)) continue;
      for (const line of changedLines(hunk, now)) {
        const at = before.line(line.at);
        const fn = before.entry && innermost(before.entry.functions, at, line.gap ? before.line(line.at + 1) : at);
        code ||= Boolean(fn);
        if (fn) {
          addBest(fn[2], PER_FUNCTION, `runs ${path}:${fn[0]}`);
          continue;
        }
        for (const part of line.parts) {
          // A type has no effect as the code runs: `tsc` has checked it.
          if (part.kind === "type") continue;
          // What a removed line declared may still be used under that name elsewhere.
          if (part.kind === "name") names.add(part.name);
          else if (part.kind === "import") imports = true;
          else whole = true;
        }
      }
    }
    // Other imports come with the code that uses them. Alone, they swap what the whole file stands on.
    if (imports && !code && names.size === 0) whole = true;
    if (names.size > 0) addUsers(names, `uses what changed in ${path}`);
    if (whole) addBest(before.entry?.any ?? [], PER_FUNCTION, `runs ${path}`);
  }

  if (changes.some(({ path }) => KEY_TESTS_FOR.some((place) => under(path, place)) && !isTest(path))) {
    addBest(map.key, map.key.length, "is a key test of the server");
  }
  return { tests };
}

const reverse = (h: Hunk): Hunk => ({
  oldStart: h.newStart,
  oldCount: h.newCount,
  newStart: h.oldStart,
  newCount: h.oldCount,
  removed: h.added,
  added: h.removed,
});

/** The smallest function with both lines in it. */
function innermost(functions: TestMap["files"][string]["functions"], from: number, to = from) {
  let found: (typeof functions)[number] | undefined;
  for (const fn of functions) {
    if (fn[0] <= from && fn[1] >= to && (!found || fn[1] - fn[0] < found[1] - found[0])) found = fn;
  }
  return found;
}

/**
 * Where a hunk touches the older side, and for each place the top-level statements its lines belong to, each read on the
 * side the line is on. Lines added beyond the ones taken out touch the gap they went into.
 */
function changedLines(hunk: Hunk, now: string[]): { at: number; gap: boolean; parts: Part[] }[] {
  const above = hunk.newCount === 0 ? hunk.newStart : hunk.newStart - 1;
  const before = [...now.slice(0, above), ...hunk.removed];
  const added = (index: number) => {
    const line = hunk.added[index];
    return line === undefined || isQuiet(line) ? [] : [topLevelPart(now, hunk.newStart + index)];
  };
  const replaced = hunk.removed.map((line, index) => ({
    at: hunk.oldStart + index,
    gap: false,
    parts: [...(isQuiet(line) ? [] : [topLevelPart(before, above + index + 1)]), ...added(index)],
  }));
  const gap = hunk.oldCount === 0 ? hunk.oldStart : hunk.oldStart + hunk.oldCount - 1;
  const more = hunk.added
    .map((_, index) => ({ at: gap, gap: true, parts: index < hunk.removed.length ? [] : added(index) }))
    .filter(({ parts }) => parts.length > 0);
  return [...replaced, ...more];
}

function addName(names: Set<string>, line: string): void {
  const found = TOP_LEVEL.exec(line)?.groups;
  if (found && found.kind !== "type" && found.kind !== "interface") names.add(found.name!);
}

type Part = { kind: "name"; name: string } | { kind: "type" | "import" | "loose" };
const LOOSE: Part = { kind: "loose" };

/** The top-level statement a line is part of. */
function topLevelPart(lines: string[], line: number): Part {
  for (let at = line; at > 0; at--) {
    // Only a line that starts at the margin starts a statement; a closing bracket there ends one.
    const text = lines[at - 1] ?? "";
    if (!/^[\w@]/.test(text)) continue;
    const found = TOP_LEVEL.exec(text)?.groups;
    if (found)
      return found.kind === "type" || found.kind === "interface"
        ? { kind: "type" }
        : { kind: "name", name: found.name! };
    return /^(?:import\b|export (?:type )?[{*])/.test(text) ? { kind: "import" } : LOOSE;
  }
  return LOOSE;
}

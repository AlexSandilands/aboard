import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { SourceMap } from "node:module";
import { join, relative, sep } from "node:path";
import type { TestProject } from "vitest/node";
import { ROOT } from "./git.ts";
import type { RawRecord } from "./record.ts";
import type { Recorded } from "./testMap.ts";

declare module "vitest" {
  export interface ProvidedContext {
    /** Where record.ts leaves what each test file ran. */
    recordTo: string;
  }
}

type Payload = ConstructorParameters<typeof SourceMap>[0];

/**
 * Vitest global setup of a run that records: once a project's tests are done, turns the places in Vite's code into
 * lines of the sources, with the source maps Vite still holds, and writes one file for the project.
 */
export default function setup(project: TestProject): () => void {
  const folder = process.env.RECORD_TESTS_TO!;
  mkdirSync(folder, { recursive: true });
  const raw = mkdtempSync(join(folder, "raw-"));
  project.provide("recordTo", raw);

  return () => {
    const maps = new Map<string, SourceMap>();
    for (const environment of Object.values(project.vite.environments)) {
      for (const { file, transformResult } of environment.moduleGraph.idToModuleMap.values()) {
        const map = transformResult?.map;
        if (!file || !map || !("mappings" in map) || !map.mappings) continue;
        maps.set(relative(ROOT, file).split(sep).join("/"), new SourceMap(map as unknown as Payload));
      }
    }
    const lineOf = (map: SourceMap, { line, column }: { line: number; column: number }): number | null => {
      const entry = map.findEntry(line, column);
      return "originalLine" in entry ? entry.originalLine + 1 : null;
    };
    const unmapped = new Set<string>();
    const recorded = readdirSync(raw).map((name): Recorded => {
      const { file, reads, functions } = JSON.parse(readFileSync(join(raw, name), "utf8")) as RawRecord;
      const lines: Recorded["functions"] = {};
      for (const [source, { made, at }] of Object.entries(functions)) {
        const map = maps.get(source);
        if (!made) {
          lines[source] = at.map(([from, to]) => [from.line + 1, to.line + 1]);
          continue;
        }
        if (!map) {
          unmapped.add(source);
          continue;
        }
        lines[source] = at.flatMap(([from, to]): [number, number][] => {
          const [first, last] = [lineOf(map, from), lineOf(map, to)];
          return first === null ? [] : [[first, Math.max(first, last ?? first)]];
        });
      }
      return { file, reads, functions: lines };
    });
    // Without its map a file's changes would pick nothing, and nobody would notice.
    if (unmapped.size > 0) throw new Error(`No source map for ${[...unmapped].join(", ")}`);
    writeFileSync(
      join(folder, `${project.name.replaceAll(/[^\w-]/g, "_")}-${process.pid}.json`),
      JSON.stringify(recorded),
    );
    rmSync(raw, { recursive: true });
  };
}

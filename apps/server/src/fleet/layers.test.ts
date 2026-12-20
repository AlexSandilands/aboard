import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Fleet's two sides (apps/server/AGENTS.md): the runner's side and what both ends share never reach into Cortex's,
// tests and type imports included. A test of a Cortex and a runner together lives in fleet/ itself.

const FLEET = fileURLToPath(new URL(".", import.meta.url));

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? files(join(dir, entry.name)) : entry.name.endsWith(".ts") ? [join(dir, entry.name)] : [],
  );
}

/** Every relative module a file names: imports, type imports, re-exports, dynamic imports and mocks. */
const specifiers = (text: string): string[] =>
  [...text.matchAll(/(?:from\s+|import\s*\(\s*|vi\.(?:do)?[mM]ock\(\s*)"(\.{1,2}\/[^"]+)"/g)].map((m) => m[1]!);

describe("fleet's sides", () => {
  it("keeps the runner's side and the shared code out of Cortex's", () => {
    const cortex = join(FLEET, "cortex");
    const crossings = ["runner", "shared"].flatMap((side) =>
      files(join(FLEET, side)).flatMap((file) =>
        specifiers(readFileSync(file, "utf8"))
          .filter((spec) => !relative(cortex, resolve(dirname(file), spec)).startsWith(".."))
          .map((spec) => `${relative(FLEET, file).replaceAll("\\", "/")} imports ${spec}`),
      ),
    );
    expect(crossings).toEqual([]);
  });

  it("finds the files of both sides", () => {
    expect(files(join(FLEET, "runner")).length).toBeGreaterThan(30);
    expect(files(join(FLEET, "shared")).length).toBeGreaterThan(3);
  });
});

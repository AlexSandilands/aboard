import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

// Every request the board makes of a provider names its entry in REQUEST_SHAPES (packages/contracts), which the proof
// test runs on every offered provider. This finds the places a request is made and fails for one that doesn't name
// its shape, so a new request can't skip the proof (AGENTS.md, "No provider gaps"; ADR 0022).

const SRC = import.meta.dirname;

const RULE =
  'Name its entry in REQUEST_SHAPES (packages/contracts/src/requestShapes.ts), adding one if it is a new shape, so the proof test runs it on every offered provider (AGENTS.md, "No provider gaps").';

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "test" || entry.name === "dev" ? [] : sources(path);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [path] : [];
  });
}

/** The text of each call that starts at a match of `opener` (which ends on its open paren), up to its close. */
function calls(text: string, opener: RegExp): Array<{ line: number; text: string }> {
  const out: Array<{ line: number; text: string }> = [];
  for (const match of text.matchAll(opener)) {
    const start = match.index + match[0].length;
    let depth = 1;
    let i = start;
    for (; i < text.length && depth > 0; i++) {
      const c = text[i];
      if (c === "(" || c === "{" || c === "[") depth++;
      else if (c === ")" || c === "}" || c === "]") depth--;
    }
    out.push({ line: text.slice(0, match.index).split("\n").length, text: text.slice(start, i - 1) });
  }
  return out;
}

const files = sources(SRC).map((path) => ({
  path: relative(SRC, path).replace(/\\/g, "/"),
  text: readFileSync(path, "utf8"),
}));

/**
 * Files that pass a request on rather than make one: the runner and the executor seam, Sail's engine adding its
 * still-on check to an automation's request, and a machine starting the request a board sent it (which carries the
 * board's shape: a job's, or an agent operation's `shape`).
 */
const RELAYS = new Set([
  "sail/engine.ts",
  "sail/actions.ts",
  "integrations/agents/headlessExecutor.ts",
  "integrations/agents/structuredRun.ts",
  "fleet/runner/runnerWork.ts",
  "fleet/runner/agentOperation.ts",
]);

describe("every request the board makes names its request shape", () => {
  it("finds the places requests are made", () => {
    const found = files.filter((f) => /runner\.start\(\{|resolveOperationModel\(/.test(f.text)).map((f) => f.path);
    expect(found).toEqual(
      expect.arrayContaining(["sail/automations/improveAutomations.ts", "integrations/settingsAsk.ts"]),
    );
  });

  it("names it when it starts a Sail run", () => {
    const missing = files
      .filter((f) => !RELAYS.has(f.path))
      .flatMap((f) =>
        calls(f.text, /runner\.start\(\{/g)
          .filter((call) => !/\bshape\b/.test(call.text))
          .map((call) => `${f.path}:${call.line}`),
      );
    expect(missing, `These runner.start calls name no request shape. ${RULE}`).toEqual([]);
  });

  it("asks the resolver for its shape's needs", () => {
    const missing = files
      .filter((f) => !RELAYS.has(f.path))
      .flatMap((f) =>
        calls(f.text, /resolveOperationModel\(/g)
          .filter((call) => !call.text.includes("requestNeeds("))
          .map((call) => `${f.path}:${call.line}`),
      );
    expect(missing, `These resolveOperationModel calls don't pass requestNeeds(<shape>). ${RULE}`).toEqual([]);
  });

  it("runs with its shape's access and lockdown when it calls the executor itself", () => {
    const missing = files
      .filter((f) => !RELAYS.has(f.path))
      .flatMap((f) =>
        calls(f.text, /(?:executor\.run\(|exec\.run\(|runStructured\(\{)/g)
          .filter((call) => !call.text.includes("requestLockdown("))
          .map((call) => `${f.path}:${call.line}`),
      );
    expect(missing, `These headless runs don't take requestLockdown(<shape>). ${RULE}`).toEqual([]);
  });
});

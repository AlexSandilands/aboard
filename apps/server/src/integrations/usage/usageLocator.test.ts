import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createUsageLocator, MISSING_TTL_MS } from "./usageLocator.ts";

const ID = "709f26ed-ce2f-4449-b7eb-3bb01f89f268";
const MINUTE = 60_000;
const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const claudeDir = mkdtempSync(join(tmpdir(), "usage-locator-"));
  roots.push(claudeDir);
  let now = 0;
  const locator = createUsageLocator({ claudeDir, codexHome: join(claudeDir, "codex") }, () => now);
  /** In a folder only the search of all of them finds: the session is asked for with none. */
  const write = () => {
    mkdirSync(join(claudeDir, "projects", "elsewhere"), { recursive: true });
    writeFileSync(join(claudeDir, "projects", "elsewhere", `${ID}.jsonl`), "{}\n");
  };
  const eager = async (at: number) => {
    now = at;
    return (await locator.files("claude-code", ID, null, { eager: true })).length;
  };
  return { write, eager };
}

describe("a session whose files aren't there yet", () => {
  it("is searched for again at once by an eager read", async () => {
    const { write, eager } = setup();
    expect(await eager(0)).toBe(0);
    write();
    expect(await eager(MINUTE)).toBe(1);
  });

  it("is searched for less and less the longer it is missing, and hourly in the end", async () => {
    const { write, eager } = setup();
    await eager(0);
    // Missing for ten minutes: the next search is ten minutes later.
    await eager(10 * MINUTE);
    write();
    expect(await eager(19 * MINUTE)).toBe(0);
    expect(await eager(20 * MINUTE)).toBe(1);

    const gone = setup();
    await gone.eager(0);
    await gone.eager(10 * MISSING_TTL_MS);
    gone.write();
    expect(await gone.eager(11 * MISSING_TTL_MS - MINUTE)).toBe(0);
    expect(await gone.eager(11 * MISSING_TTL_MS)).toBe(1);
  });
});

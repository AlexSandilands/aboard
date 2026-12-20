import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterAll, describe, expect, it } from "vitest";
import { createRepos } from "../db/repos/index.ts";
import { claudeProjectSlug } from "../integrations/agents/claudeSessionTitle.ts";
import { createTestHarness } from "../test/harness.ts";
import { createCore } from "./core.ts";
import { createUsageService } from "./usage.ts";

// How long the usage sweep blocks the event loop on a large home dir (docs/features/token-usage.md#the-sweep). Too
// slow and too machine-dependent for every run: `USAGE_BENCH=1 pnpm --filter @repo/server exec vitest run
// src/services/usage.bench.test.ts --disableConsoleIntercept`. It prints the longest block and each sweep's total time.

const AT = "2026-11-10T12:00:00.000Z";
const CWD = "/work/bench";
const uuid = (n: number, prefix = "a") => `${prefix}${String(n).padStart(7, "0")}-ce2f-4449-b7eb-3bb01f89f268`;
const PAD = "x".repeat(1800);

/** One assistant message with usage, about 2 KB like a real one. */
const message = (session: string, id: string) =>
  `${JSON.stringify({
    type: "assistant",
    sessionId: session,
    requestId: `r-${id}`,
    timestamp: AT,
    message: {
      id,
      model: "claude-sonnet-5-5",
      content: [{ type: "text", text: PAD }],
      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100 },
    },
  })}\n`;

const codexLines = (n: number) =>
  Array.from({ length: n }, (_, i) =>
    JSON.stringify({
      timestamp: AT,
      type: "token_usage_record",
      payload: { response_id: `resp-${i}`, usage: { input_tokens: 100, cached_input_tokens: 50, output_tokens: 7 } },
    }),
  ).join("\n") + "\n";

/** The longest the loop went without a turn while `fn` ran, and how long `fn` took. */
async function longestBlock(fn: () => Promise<unknown>): Promise<{ longestMs: number; totalMs: number }> {
  let longest = 0;
  let last = performance.now();
  let done = false;
  const ping = () => {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
    if (!done) setImmediate(ping);
  };
  setImmediate(ping);
  const start = performance.now();
  await fn();
  const totalMs = performance.now() - start;
  done = true;
  // One more turn, so a block at the very end is counted.
  await new Promise((resolve) => setImmediate(resolve));
  return { longestMs: Math.round(longest), totalMs: Math.round(totalMs) };
}

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(!process.env.USAGE_BENCH)("usage sweep benchmark", () => {
  it("measures the longest event-loop block during a sweep of about 200 sessions", { timeout: 300_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), "usage-bench-"));
    roots.push(root);
    const claudeDir = join(root, "claude");
    const codexHome = join(root, "codex");
    const projects = join(claudeDir, "projects");
    // 60 other projects' folders, so a session whose cwd misses is searched for across all of them.
    for (let i = 0; i < 60; i++) mkdirSync(join(projects, `-work-other-${i}`), { recursive: true });
    const here = join(projects, claudeProjectSlug(CWD));
    mkdirSync(here, { recursive: true });

    const h = createTestHarness();
    const s = h.services;
    const project = s.projects.create({ title: "Bench", workspaceRoot: CWD });
    const task = s.tasks.create({
      projectId: project.id,
      title: "Bench",
      plan: { phases: [{ title: "Do", steps: [{ title: "it" }] }] },
    });
    const link = (harness: "claude-code" | "codex", sessionId: string, cwd: string) =>
      s.links.add(task.id, { agentSession: { harness, sessionId, cwd } }, "bench");

    // 150 Claude sessions of about 200 KB: half where their cwd says, half in another project's folder.
    for (let n = 0; n < 150; n++) {
      const id = uuid(n);
      const folder = n % 2 === 0 ? here : join(projects, `-work-other-${n % 60}`);
      writeFileSync(
        join(folder, `${id}.jsonl`),
        Array.from({ length: 100 }, (_, i) => message(id, `m${n}-${i}`)).join(""),
      );
      link("claude-code", id, CWD);
    }
    // One transcript of about 31 MB, just under the 32 MiB one read takes.
    const big = uuid(999);
    const bigPath = join(here, `${big}.jsonl`);
    for (let part = 0; part < 15; part++)
      appendFileSync(bigPath, Array.from({ length: 1000 }, (_, i) => message(big, `big${part}-${i}`)).join(""));
    link("claude-code", big, CWD);
    // 20 linked sessions whose transcripts are gone (Claude Code's 30-day cleanup).
    for (let n = 0; n < 20; n++) link("claude-code", uuid(n, "b"), CWD);

    // A deep Codex tree: two years of day folders with a few rollouts each, 30 linked sessions, 10 of them gone.
    for (let y = 2025; y <= 2026; y++)
      for (let m = 1; m <= 12; m++)
        for (let d = 1; d <= 28; d++) {
          const dir = join(codexHome, "sessions", String(y), String(m).padStart(2, "0"), String(d).padStart(2, "0"));
          mkdirSync(dir, { recursive: true });
          writeFileSync(join(dir, `rollout-${y}-${m}-${d}-${uuid(d, "f")}.jsonl`), "");
        }
    for (let n = 0; n < 30; n++) {
      const id = uuid(n, "c");
      if (n >= 10) {
        const dir = join(codexHome, "sessions", "2025", String((n % 12) + 1).padStart(2, "0"), "03");
        writeFileSync(join(dir, `rollout-2025-x-${id}.jsonl`), codexLines(200));
      }
      link("codex", id, CWD);
    }

    const repos = createRepos(h.db);
    const core = createCore({ db: h.db, repos, bus: h.bus, t3Status: () => h.integrations.t3Status() });
    const usage = createUsageService(core, { dirs: { claudeDir, codexHome } });

    const first = await longestBlock(() => usage.sweep());
    const output = () =>
      repos.sessionUsage
        .rowsForSessions([{ harness: "claude-code", sessionId: big }])
        .reduce((n, r) => n + r.tokens.output, 0);
    // Every message of the big transcript read, not only its first slices.
    expect(output()).toBe(15_000 * 5);
    const unchanged = await longestBlock(() => usage.sweep());
    appendFileSync(bigPath, Array.from({ length: 50 }, (_, i) => message(big, `more-${i}`)).join(""));
    const grown = await longestBlock(() => usage.sweep());
    expect(output()).toBe(15_050 * 5);
    console.log(
      `[usage bench] longest block / total: first sweep ${first.longestMs} / ${first.totalMs} ms, ` +
        `unchanged ${unchanged.longestMs} / ${unchanged.totalMs} ms, one file grown ${grown.longestMs} / ${grown.totalMs} ms`,
    );
    usage.stop();
  });
});

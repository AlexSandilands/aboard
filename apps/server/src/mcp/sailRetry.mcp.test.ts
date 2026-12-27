import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { prReviewDedupeKey, REVIEW_ROUNDS_USED_UP, reviewHandoffKey, SAIL_REVIEW_PRS } from "@repo/contracts";
import { SAIL_FIX_PRS, fixPrs } from "../sail/automations/fixPrs.ts";
import { reviewPrs } from "../sail/automations/reviewPrs.ts";
import { SAIL_START_PLANNED, startPlanned } from "../sail/automations/startPlanned.ts";
import { createTestHarness } from "../test/harness.ts";
import { signInBrowser } from "../test/signIn.ts";

type Harness = ReturnType<typeof createTestHarness>;

async function connect(h: Harness) {
  const client = new Client({ name: "orchestrator", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL("http://127.0.0.1:4317/mcp"), {
    fetch: (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const headers = new Headers(init?.headers);
      headers.set("host", "127.0.0.1:4317");
      return Promise.resolve(h.request(url.pathname + url.search, { ...init, headers }));
    },
  });
  await client.connect(transport);
  return client;
}

const LOCKED = `cannot lock ref 'refs/remotes/origin/x': is at ${"a".repeat(40)} but expected ${"b".repeat(40)}`;

describe("retrying a Sail run", () => {
  let h: Harness;
  let agent: Client;
  let taskId: string;

  const call = async (name: string, args: Record<string, unknown>) => {
    const result = (await agent.callTool({ name, arguments: args })) as CallToolResult;
    const text = result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
    return { text, isError: result.isError === true };
  };

  /** A run of an automation on the task that ended as given. */
  const endedRun = (
    automation: string,
    key: string,
    status: "failed" | "skipped" | "succeeded",
    output: Record<string, unknown> = {},
  ) => {
    const s = h.services;
    const run = s.sail.record({
      automation,
      candidate: { dedupeKey: key, summary: `do ${key}`, taskId, projectId: null },
      dryRun: false,
    })!;
    s.sail.start(run.id);
    return s.sail.finish(run.id, {
      status,
      output,
      ...(status === "failed" ? { error: "the board restarted", needsAttention: true } : {}),
    });
  };

  beforeEach(async () => {
    h = createTestHarness({ integrations: { automations: [startPlanned, fixPrs, reviewPrs] } });
    agent = await connect(h);
    const project = h.services.projects.create({ title: "Alpha", repository: "github.com/acme/alpha" });
    taskId = h.services.tasks.create({ projectId: project.id, title: "Thing" }).id;
  });
  afterEach(async () => {
    await agent.close();
    h.db.close();
  });

  /** Three failures in a row of an automation in the task's project, which pause it there. */
  const pauseWith = (automation: string, error: string) => {
    const s = h.services;
    const { projectId } = s.tasks.summary(taskId);
    for (const n of [1, 2, 3]) {
      const run = s.sail.record({
        automation,
        candidate: { dedupeKey: `pause:${n}`, summary: "review", taskId, projectId },
        dryRun: false,
      })!;
      s.sail.start(run.id);
      s.sail.finish(run.id, { status: "failed", error });
    }
    return s.sail.autoPausesIn(projectId)[0]!;
  };

  it("says everywhere an agent looks that an automation paused itself, why, and that only the user resumes it", async () => {
    const epic = h.services.tasks.create({
      projectId: h.services.tasks.summary(taskId).projectId,
      title: "Big",
      kind: "epic",
    });
    expect((await call("get_task", { task: "#1" })).text).not.toContain("paused itself");
    pauseWith(SAIL_REVIEW_PRS, "No reviewer is set up");
    for (const [tool, args] of [
      ["get_task", { task: "#1" }],
      ["board_overview", {}],
      ["epic_overview", { task: epic.id }],
    ] as const) {
      const { text } = await call(tool, args);
      expect(`${tool}: ${text}`).toContain("Sail's Review PRs paused itself in this project at ");
      expect(`${tool}: ${text}`).toContain("Only the user can resume it, in Settings → Sail → Automations");
      expect(`${tool}: ${text}`).toContain("Why: Failed 3 times in a row. The last: No reviewer is set up");
    }
    // Nothing of Sail's is left to wait for once it is done.
    await call("close_task", { task: "#1", resolution: "wont_do" });
    expect((await call("get_task", { task: "#1" })).text).not.toContain("paused itself");
  });

  it("says that a retry waits for the user while the automation is paused, or when the pause lifts", async () => {
    const { projectId } = pauseWith(SAIL_REVIEW_PRS, "No reviewer is set up");
    const held = (await call("retry_sail_run", { task: "#1" })).text;
    expect(held).toContain("nothing happens yet: Review PRs paused itself in this project");
    expect(held).toContain("Only the user can resume it");
    expect(held).not.toContain("Its next pass acts");

    h.services.sail.resumeAutoPause(SAIL_REVIEW_PRS, projectId);
    endedRun(SAIL_REVIEW_PRS, "after", "failed");
    expect((await call("retry_sail_run", { task: "#1" })).text).toContain("Its next pass acts");
  });

  it("names the pause also when the task has no run to retry", async () => {
    const { projectId } = pauseWith(SAIL_REVIEW_PRS, "No reviewer is set up");
    h.services.tasks.create({ projectId, title: "Its PR was opened during the pause" });
    const none = await call("retry_sail_run", { task: "#2" });
    expect(none.isError).toBe(true);
    expect(none.text).toContain("no failed or skipped Sail run to retry, so nothing was asked of Sail.");
    expect(none.text).toContain("Sail's Review PRs paused itself in this project at ");
    expect(none.text).toContain("Only the user can resume it");
    // By the automation asked for, by title too; another one's pause isn't why.
    const reviews = await call("retry_sail_run", { task: "#2", automation: "Review PRs" });
    expect(reviews.text).toContain("Review PRs paused itself");
    for (const args of [{ automation: SAIL_FIX_PRS }, { freshBudget: true }]) {
      expect((await call("retry_sail_run", { task: "#2", ...args })).text).not.toContain("paused itself");
    }

    // Its one failed run is with Sail already.
    endedRun(SAIL_REVIEW_PRS, "mine", "failed");
    while (!(await call("retry_sail_run", { task: "#1" })).isError);
    expect((await call("retry_sail_run", { task: "#1" })).text).toContain("Review PRs paused itself");
  });

  it("says when a pause made by passing errors lifts by itself", async () => {
    const { resumeAt } = pauseWith(SAIL_REVIEW_PRS, LOCKED);
    const at = `It lifts by itself at ${resumeAt!.slice(0, 16).replace("T", " ")} UTC. Only the user can resume it sooner`;
    expect((await call("get_task", { task: "#1" })).text).toContain(at);
    expect((await call("retry_sail_run", { task: "#1" })).text).toContain(at);
  });

  it("retries the task's newest failed or skipped run, by automation when asked", async () => {
    expect((await call("retry_sail_run", { task: "#1" })).text).toContain("no failed or skipped Sail run");

    endedRun(SAIL_START_PLANNED, "start:c", "succeeded");
    const older = endedRun(SAIL_START_PLANNED, "start:a", "failed");
    expect(h.services.tasks.summary(taskId).attention.map((a) => a.kind)).toContain("sail");
    endedRun("custom:x", "other:b", "skipped");

    const byTitle = await call("retry_sail_run", { task: "#1", automation: "Start planned tasks" });
    expect(byTitle.isError).toBe(false);
    expect(byTitle.text).toContain("Asked Start planned tasks to try again (do start:a)");
    const runs = h.services.sail.runsForTask(taskId);
    expect(runs.find((r) => r.id === older.id)).toMatchObject({
      dedupeKey: `retried:${older.id}:start:a`,
      needsAttention: false,
      status: "failed",
    });

    // The newest retryable one is the skipped custom run; after that nothing is left.
    expect((await call("retry_sail_run", { task: "#1" })).text).toContain("try again (do other:b)");
    expect((await call("retry_sail_run", { task: "#1", automation: SAIL_START_PLANNED })).text).toContain(
      `no failed or skipped ${SAIL_START_PLANNED} Sail run`,
    );
  });

  it("gives Fix PRs a fresh budget only when asked, and not past its cap", async () => {
    // The checks' budget gave up, then an attempt on comments (a budget of its own) failed.
    const notice = endedRun(SAIL_FIX_PRS, "fix:gave_up:L1:review", "skipped");
    // A head the task's PR has moved past (it has no PR at all here): never the one renewed.
    endedRun(SAIL_FIX_PRS, `fix:gave_up:L1:${"a".repeat(40)}`, "skipped");
    const failed = endedRun(SAIL_FIX_PRS, "fix:pr:L1:abc:comments@1", "failed");

    // The plain retry takes the failed attempt and leaves the notice: a fresh budget is never spent by default.
    const plain = await call("retry_sail_run", { task: "#1", automation: "fix_prs" });
    expect(plain.text).toContain("try again (do fix:pr:L1:abc:comments@1)");
    expect(h.services.sail.runsForTask(taskId).find((r) => r.id === failed.id)?.dedupeKey).toMatch(/^retried:/);
    const none = await call("retry_sail_run", { task: "#1" });
    expect(none.isError).toBe(true);
    expect(none.text).toContain("pass freshBudget: true");

    expect((await call("retry_sail_run", { task: "#1", freshBudget: true })).text).toContain(
      "try again (do fix:gave_up:L1:review)",
    );
    expect(h.services.sail.runsForTask(taskId).find((r) => r.id === notice.id)?.dedupeKey).toMatch(/^retried:/);
    // Fix PRs gives up again under the same key, which the retry freed: one more grant, then the cap.
    endedRun(SAIL_FIX_PRS, "fix:gave_up:L1:review", "skipped");
    expect((await call("retry_sail_run", { task: "#1", freshBudget: true })).isError).toBe(false);
    endedRun(SAIL_FIX_PRS, "fix:gave_up:L1:review", "skipped");
    const capped = await call("retry_sail_run", { task: "#1", freshBudget: true });
    expect(capped.isError).toBe(true);
    expect(capped.text).toContain("Fix PRs has already been given 2 fresh budgets");
  });

  it("leaves a failed run alone once the same automation has run again since", async () => {
    endedRun(SAIL_START_PLANNED, "start:a", "failed");
    endedRun(SAIL_START_PLANNED, "start:b", "succeeded");
    const refused = await call("retry_sail_run", { task: "#1" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("no failed or skipped Sail run");
  });

  const HEAD = "a".repeat(40);

  it("retries a failed reviewer's run after the reviews were handed over, over MCP and REST", async () => {
    const codex = prReviewDedupeKey("L1", HEAD, "codex");
    const handedOver = () => {
      const failed = endedRun(SAIL_REVIEW_PRS, codex, "failed");
      endedRun(SAIL_REVIEW_PRS, prReviewDedupeKey("L1", HEAD, "claude"), "succeeded");
      endedRun(SAIL_REVIEW_PRS, reviewHandoffKey("L1", HEAD, "review@1"), "succeeded");
      return failed;
    };
    const failed = handedOver();
    const retried = await call("retry_sail_run", { task: "#1", automation: "review_prs" });
    expect(retried.isError).toBe(false);
    expect(retried.text).toContain(`Asked Review PRs to try again (do ${codex})`);
    expect(h.services.sail.runsForTask(taskId).find((r) => r.id === failed.id)?.dedupeKey).toMatch(/^retried:/);

    // It fails the same way again, and can be handed back again.
    const again = endedRun(SAIL_REVIEW_PRS, codex, "failed");
    // Sail's routes are the owner's, at a signed-in browser, on a Cortex.
    const browser = await signInBrowser(h);
    const response = await browser.request(`/api/sail/runs/${again.id}/retry`, { method: "POST" });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ dedupeKey: `retried:${again.id}:${codex}`, needsAttention: false });
  });

  it("takes a failed run before a newer notice that the reviews are used up, which grants one more", async () => {
    const codex = prReviewDedupeKey("L1", HEAD, "codex");
    const claude = prReviewDedupeKey("L1", HEAD, "claude");
    endedRun(SAIL_REVIEW_PRS, codex, "failed");
    endedRun(SAIL_REVIEW_PRS, claude, "skipped", { [REVIEW_ROUNDS_USED_UP]: true });
    expect((await call("retry_sail_run", { task: "#1" })).text).toContain(`try again (do ${codex})`);
    // With nothing else left, the notice is picked as before.
    expect((await call("retry_sail_run", { task: "#1" })).text).toContain(`try again (do ${claude})`);
  });

  it("retries over REST, once, and never a dry run", async () => {
    const failed = endedRun(SAIL_START_PLANNED, "start:a", "failed");
    // Sail's routes are the owner's, at a signed-in browser, on a Cortex.
    const browser = await signInBrowser(h);
    const first = await browser.request(`/api/sail/runs/${failed.id}/retry`, { method: "POST" });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ dedupeKey: `retried:${failed.id}:start:a` });
    expect((await browser.request(`/api/sail/runs/${failed.id}/retry`, { method: "POST" })).status).toBe(409);

    const dry = h.services.sail.record({
      automation: SAIL_START_PLANNED,
      candidate: { dedupeKey: "start:dry", summary: "start", taskId },
      dryRun: true,
    })!;
    expect((await browser.request(`/api/sail/runs/${dry.id}/retry`, { method: "POST" })).status).toBe(400);
    expect((await browser.request("/api/sail/runs/nope/retry", { method: "POST" })).status).toBe(404);

    // A run the automation has run again since is history, over REST too.
    const old = endedRun(SAIL_START_PLANNED, "start:old", "failed");
    await new Promise((r) => setTimeout(r, 5));
    endedRun(SAIL_START_PLANNED, "start:new", "succeeded");
    const superseded = await browser.request(`/api/sail/runs/${old.id}/retry`, { method: "POST" });
    expect(superseded.status).toBe(409);
    expect(h.services.sail.runsForTask(taskId).find((r) => r.id === old.id)?.dedupeKey).toBe("start:old");
  });
});

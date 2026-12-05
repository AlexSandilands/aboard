import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BRAND,
  EMPTY_MODEL_TIERS,
  resolveOperationModel,
  type AgentHarness,
  type OperationNeed,
  type OperationSettings,
} from "@repo/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { fakeAcpEnv, startRunToolsServer, writeFakeAcpAgent, type FakeAcpPlan } from "../test/fakeAcpAgent.ts";
import { PROCESS_TEST_TIMEOUT } from "../test/timeouts.ts";
import type { AgentArgsInput, HeadlessDriver } from "./headlessAgent.ts";
import { HEADLESS_DRIVERS, headlessDriverFor } from "./headlessDrivers.ts";
import { createHeadlessExecutor, type HeadlessExecutor } from "./headlessExecutor.ts";
import { runStructured } from "./structuredRun.ts";

// Outcome-level conformance suite for every headless driver in HEADLESS_DRIVERS.
// Runs real fake CLI processes through the headless executor seam (never mocks `runAgent` and never asserts argv,
// which per-driver tests already pin), and any future provider has to pass it. A driver that also runs some jobs as a
// conversation (Antigravity over ACP) passes it on that path too, against a fake ACP agent and a real run endpoint.

const SESSION_ID = "0199a213-81c0-7800-8aa1-bbab2a035a53";
const BAD_MODEL = "nonexistent-conformance-model";

const OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    answer: { type: "string" },
    note: { type: "string" },
  },
  required: ["answer"],
} as const;

const OutputShape = z.object({
  answer: z.string(),
  note: z.string().optional(),
});

type FakeScenario =
  | "ok"
  | "structured-valid"
  | "structured-invalid-json"
  | "structured-wrong-shape"
  | "structured-missing"
  | "structured-duplicate"
  | "early-exit-empty"
  | "early-exit-partial"
  | "bad-model"
  | "hang";

/** Fake CLI script run as a real child process; the harness + scenario arrive via env vars. */
const FAKE_CLI_SCRIPT = `#!/usr/bin/env node
import { writeFileSync } from "node:fs";

const harness = process.env.CONFORMANCE_HARNESS;
const scenario = process.env.CONFORMANCE_SCENARIO;
const sessionId = process.env.CONFORMANCE_SESSION_ID;
const badModel = process.env.CONFORMANCE_BAD_MODEL;
const readyFile = process.env.CONFORMANCE_READY_FILE;

const emit = (...lines) => process.stdout.write(lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\\n") + "\\n");

// Drain stdin so the parent's write never hits EPIPE.
process.stdin.resume();

if (scenario === "hang") {
  if (readyFile) writeFileSync(readyFile, "ready");
  setInterval(() => {}, 1000);
} else if (scenario === "early-exit-empty") {
  process.stderr.write("fatal: unexpected crash\\n");
  process.exit(1);
} else if (harness === "claude-code") {
  switch (scenario) {
    case "ok":
      emit({ type: "result", subtype: "success", is_error: false, session_id: sessionId, result: "done", total_cost_usd: 0.01 });
      break;
    case "structured-valid":
      emit({ type: "result", subtype: "success", is_error: false, session_id: sessionId, structured_output: { answer: "ok" } });
      break;
    case "structured-invalid-json":
      emit("not json at all");
      break;
    case "structured-wrong-shape":
      emit({ type: "result", subtype: "success", is_error: false, session_id: sessionId, structured_output: { answer: 42 } });
      break;
    case "structured-missing":
      emit({ type: "result", subtype: "success", is_error: false, session_id: sessionId, result: "plain text only" });
      break;
    case "structured-duplicate":
      emit(
        { type: "result", subtype: "success", is_error: false, session_id: sessionId, structured_output: { answer: "first" } },
        { type: "result", subtype: "success", is_error: false, session_id: sessionId, structured_output: { answer: "second" } },
      );
      break;
    case "early-exit-partial":
      emit({ type: "result", subtype: "error_max_turns", is_error: true, session_id: sessionId });
      break;
    case "bad-model":
      emit({ type: "result", subtype: "error_during_execution", is_error: true, result: "Model not found: " + badModel });
      break;
  }
} else if (harness === "codex") {
  switch (scenario) {
    case "ok":
      emit(
        { type: "thread.started", thread_id: sessionId },
        { type: "item.completed", item: { id: "i1", type: "agent_message", text: "done" } },
        { type: "turn.completed" },
      );
      break;
    case "structured-valid":
      // Strict mode makes optional fields nullable; fromStrict strips null back out.
      emit(
        { type: "thread.started", thread_id: sessionId },
        { type: "item.completed", item: { id: "i1", type: "agent_message", text: JSON.stringify({ answer: "ok", note: null }) } },
        { type: "turn.completed" },
      );
      break;
    case "structured-invalid-json":
      emit(
        { type: "thread.started", thread_id: sessionId },
        { type: "item.completed", item: { id: "i1", type: "agent_message", text: "not json" } },
        { type: "turn.completed" },
      );
      break;
    case "structured-wrong-shape":
      emit(
        { type: "thread.started", thread_id: sessionId },
        { type: "item.completed", item: { id: "i1", type: "agent_message", text: JSON.stringify({ answer: 42, note: null }) } },
        { type: "turn.completed" },
      );
      break;
    case "structured-missing":
      emit({ type: "thread.started", thread_id: sessionId }, { type: "turn.completed" });
      break;
    case "structured-duplicate":
      emit(
        { type: "thread.started", thread_id: sessionId },
        { type: "item.completed", item: { id: "i1", type: "agent_message", text: JSON.stringify({ answer: "first", note: null }) } },
        { type: "item.completed", item: { id: "i2", type: "agent_message", text: JSON.stringify({ answer: "second", note: null }) } },
        { type: "turn.completed" },
      );
      break;
    case "early-exit-partial":
      emit({ type: "thread.started", thread_id: sessionId });
      break;
    case "bad-model":
      emit(
        { type: "thread.started", thread_id: sessionId },
        { type: "turn.failed", error: { message: JSON.stringify({ error: { message: "The model " + badModel + " does not exist" } }) } },
      );
      break;
  }
} else if (harness === "copilot-cli") {
  switch (scenario) {
    case "ok":
      emit(
        { type: "session.start", data: { sessionId } },
        { type: "assistant.message", data: { content: "done" } },
        { type: "session.task_complete", data: { summary: "done" } },
      );
      break;
    case "early-exit-partial":
      emit({ type: "session.start", data: { sessionId } });
      break;
    case "bad-model":
      emit(
        { type: "session.start", data: { sessionId } },
        { type: "session.error", data: { message: "Unknown model: " + badModel } },
      );
      break;
  }
} else if (harness === "antigravity") {
  switch (scenario) {
    case "ok":
      emit(
        { event: "init", conversation_id: sessionId },
        { event: "result", result: { conversation_id: sessionId, status: "SUCCESS", response: "done" } },
      );
      break;
    case "structured-valid":
      emit(
        { event: "init", conversation_id: sessionId },
        { event: "result", result: { conversation_id: sessionId, status: "SUCCESS", response: "", structured_output: { answer: "ok" } } },
      );
      break;
    case "structured-invalid-json":
      emit(
        { event: "init", conversation_id: sessionId },
        { event: "result", result: { conversation_id: sessionId, status: "SUCCESS", response: "not json" } },
      );
      break;
    case "structured-wrong-shape":
      emit(
        { event: "init", conversation_id: sessionId },
        { event: "result", result: { conversation_id: sessionId, status: "SUCCESS", response: "", structured_output: { answer: 42 } } },
      );
      break;
    case "structured-missing":
      emit(
        { event: "init", conversation_id: sessionId },
        { event: "result", result: { conversation_id: sessionId, status: "SUCCESS", response: "plain text only" } },
      );
      break;
    case "structured-duplicate":
      emit(
        { event: "init", conversation_id: sessionId },
        { event: "result", result: { conversation_id: sessionId, status: "SUCCESS", response: "", structured_output: { answer: "first" } } },
        { event: "result", result: { conversation_id: sessionId, status: "SUCCESS", response: "", structured_output: { answer: "second" } } },
      );
      break;
    case "early-exit-partial":
      emit({ event: "init", conversation_id: sessionId });
      break;
    case "bad-model":
      emit(
        { event: "init", conversation_id: sessionId },
        { event: "result", result: { conversation_id: sessionId, status: "ERROR", error: "Unknown model: " + badModel } },
      );
      break;
  }
}
`;

const MATRIX: readonly AgentHarness[] = ["claude-code", "codex", "copilot-cli", "antigravity"];

const NEEDS_TO_CHECK: readonly Exclude<OperationNeed, "edit">[] = [
  "outputSchema",
  "readOnly",
  "untrusted",
  "noTools",
  "toolRules",
  "runTools",
];

function settingsWithOnly(harness: AgentHarness): OperationSettings {
  return {
    providers: [{ id: harness, enabled: true }],
    modelTiers: EMPTY_MODEL_TIERS,
    modelProfiles: [],
    operationModels: {},
  };
}

describe("headless driver conformance suite", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  const executor = createHeadlessExecutor();
  let dir = "";
  let fakeCli = "";

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-conformance-`));
    const script = join(dir, "fake-cli.mjs");
    writeFileSync(script, FAKE_CLI_SCRIPT);
    if (process.platform !== "win32") {
      chmodSync(script, 0o755);
      fakeCli = script;
    } else {
      const shim = join(dir, "fake-cli.cmd");
      writeFileSync(shim, `@"${process.execPath}" "%~dp0fake-cli.mjs" %*\r\n`);
      fakeCli = shim;
    }
  });

  afterAll(() => {
    rmSync(dir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 200,
    });
  });

  it("covers every registered driver in HEADLESS_DRIVERS", () => {
    const registered = (Object.entries(HEADLESS_DRIVERS) as Array<[AgentHarness, HeadlessDriver | null]>)
      .filter(([, driver]) => driver !== null)
      .map(([harness]) => harness)
      .sort();
    expect([...MATRIX].sort()).toEqual(registered);
  });

  describe.each(MATRIX)("%s", (harness) => {
    const driver = headlessDriverFor(harness);

    const baseInput = (extra: Partial<AgentArgsInput> = {}): AgentArgsInput => ({
      access: "edit",
      budgetUsd: 1,
      sessionId: SESSION_ID,
      model: null,
      defaultBranch: "main",
      ...extra,
    });

    const runScenario = (
      scenario: FakeScenario,
      opts: {
        input?: Partial<AgentArgsInput>;
        timeoutMs?: number;
        signal?: AbortSignal;
        onSessionId?: (id: string) => void;
        readyFile?: string;
      } = {},
    ) =>
      executor.run(driver, {
        cli: fakeCli,
        cwd: dir,
        prompt: "conformance prompt",
        timeoutMs: opts.timeoutMs ?? 10_000,
        ...(opts.signal ? { signal: opts.signal } : {}),
        ...(opts.onSessionId ? { onSessionId: opts.onSessionId } : {}),
        env: {
          CONFORMANCE_HARNESS: harness,
          CONFORMANCE_SCENARIO: scenario,
          CONFORMANCE_SESSION_ID: SESSION_ID,
          CONFORMANCE_BAD_MODEL: BAD_MODEL,
          ...(opts.readyFile ? { CONFORMANCE_READY_FILE: opts.readyFile } : {}),
        },
        input: baseInput(opts.input),
      });

    it("reports the session id (and streams it via onSessionId when not preset)", async () => {
      const streamed: string[] = [];
      const outcome = await runScenario("ok", {
        onSessionId: (id) => streamed.push(id),
      });
      expect(outcome.ok).toBe(true);
      expect(outcome.sessionId).toBe(SESSION_ID);
      expect(streamed).toEqual(driver.capabilities.presetSessionId ? [] : [SESSION_ID]);
    });

    it.runIf(driver.capabilities.outputSchema)("structured output: valid", async () => {
      const out = await runStructured({
        executor,
        driver,
        cli: fakeCli,
        cwd: dir,
        prompt: "conformance prompt",
        timeoutMs: 10_000,
        env: {
          CONFORMANCE_HARNESS: harness,
          CONFORMANCE_SCENARIO: "structured-valid",
          CONFORMANCE_SESSION_ID: SESSION_ID,
        },
        input: { ...baseInput(), outputSchema: OUTPUT_SCHEMA },
        schema: OutputShape,
        what: "conformance",
      });
      expect(out.output).toEqual({ answer: "ok" });
    });

    it.runIf(driver.capabilities.outputSchema)("structured output: invalid JSON or wrong shape fails", async () => {
      // Non-JSON / unparseable structured output: either fails in outcome or throws.
      let nonJsonFailed = false;
      try {
        const outcome = await runScenario("structured-invalid-json", {
          input: { outputSchema: OUTPUT_SCHEMA },
        });
        nonJsonFailed = !outcome.ok && Boolean(outcome.error);
      } catch {
        nonJsonFailed = true;
      }
      expect(nonJsonFailed).toBe(true);

      // Wrong-shape JSON fails zod check in runStructured.
      await expect(
        runStructured({
          executor,
          driver,
          cli: fakeCli,
          cwd: dir,
          prompt: "conformance prompt",
          timeoutMs: 10_000,
          env: {
            CONFORMANCE_HARNESS: harness,
            CONFORMANCE_SCENARIO: "structured-wrong-shape",
            CONFORMANCE_SESSION_ID: SESSION_ID,
          },
          input: { ...baseInput(), outputSchema: OUTPUT_SCHEMA },
          schema: OutputShape,
          what: "conformance",
        }),
      ).rejects.toThrow("expected shape");
    });

    it.runIf(driver.capabilities.outputSchema)("structured output: missing fails", async () => {
      const outcome = await runScenario("structured-missing", {
        input: { outputSchema: OUTPUT_SCHEMA },
      });
      expect(outcome.ok).toBe(false);
      expect(outcome.error).toBeTruthy();
    });

    it.runIf(driver.capabilities.outputSchema)(
      "structured output: duplicate resolves to the last valid output",
      async () => {
        const outcome = await runScenario("structured-duplicate", {
          input: { outputSchema: OUTPUT_SCHEMA },
        });
        expect(outcome.ok).toBe(true);
        expect(outcome.output).toEqual({ answer: "second" });
      },
    );

    it.runIf(!driver.capabilities.outputSchema)("structured output: refused when capability is no", () => {
      const res = resolveOperationModel("taskRun", { needs: ["outputSchema"] }, settingsWithOnly(harness));
      expect(res.ok).toBe(false);
    });

    it("abort stops a running CLI and rejects with the signal's reason", async () => {
      const readyFile = join(dir, `ready-${harness}-${Date.now()}.txt`);
      const stop = new AbortController();
      const running = runScenario("hang", {
        signal: stop.signal,
        readyFile,
        timeoutMs: 30_000,
      });
      await expect.poll(() => existsSync(readyFile), { timeout: 5_000 }).toBe(true);
      stop.abort(new Error("aborted by conformance suite"));
      await expect(running).rejects.toThrow("aborted by conformance suite");
    });

    it("timeout stops a hung CLI and rejects naming the driver", async () => {
      await expect(runScenario("hang", { timeoutMs: 300 })).rejects.toThrow(`${driver.label} didn't finish within`);
    });

    it("early exit (non-zero empty or truncated stream) never succeeds", async () => {
      await expect(runScenario("early-exit-empty")).rejects.toThrow("exited with code 1");
      const partial = await runScenario("early-exit-partial");
      expect(partial.ok).toBe(false);
      expect(partial.error).toBeTruthy();
    });

    it("bad model fails with the model's error", async () => {
      const outcome = await runScenario("bad-model", {
        input: { model: BAD_MODEL },
      });
      expect(outcome.ok).toBe(false);
      expect(outcome.error).toContain(BAD_MODEL);
    });

    it("every capability graded 'no' is refused by the resolver", () => {
      const missing = NEEDS_TO_CHECK.filter((need) => !driver.capabilities[need]);
      const results = missing.map((need) => ({
        need,
        ok: resolveOperationModel("taskRun", { needs: [need] }, settingsWithOnly(harness)).ok,
      }));
      expect(results).toEqual(missing.map((need) => ({ need, ok: false })));
    });

    it.runIf(driver.runs !== undefined)("print mode refuses the runs its conversation path takes", () => {
      const taken = (["read-only", "none"] as const).filter((access) => driver.runs?.(baseInput({ access })));
      expect(taken.length).toBeGreaterThan(0);
      for (const access of taken) expect(() => driver.args?.(baseInput({ access }))).toThrow("over ACP");
    });
  });
});

/** The same outcomes on the conversation path: read-only runs of a driver whose `run` takes them. */
const CONVERSATION_MATRIX = (Object.entries(HEADLESS_DRIVERS) as Array<[AgentHarness, HeadlessDriver | null]>).flatMap(
  ([harness, driver]) =>
    driver?.run && driver.runs?.({ access: "read-only" } as AgentArgsInput) !== false ? [harness] : [],
);

describe("headless driver conformance suite: conversation drivers", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  let agent: ReturnType<typeof writeFakeAcpAgent>;
  let server: Awaited<ReturnType<typeof startRunToolsServer>>;
  let executor: HeadlessExecutor;
  let dir = "";

  beforeAll(async () => {
    agent = writeFakeAcpAgent();
    server = await startRunToolsServer();
    executor = createHeadlessExecutor({ runTools: server.minter });
    dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-conformance-acp-`));
  });

  afterAll(async () => {
    agent.cleanup();
    await server.close();
    rmSync(dir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 200,
    });
  });

  it("covers Antigravity's read-only and no-tools runs", () => {
    expect(CONVERSATION_MATRIX).toEqual(["antigravity"]);
  });

  describe.each(CONVERSATION_MATRIX)("%s", (harness) => {
    const driver = headlessDriverFor(harness);
    const submit = (answer: unknown) => ({
      mcp: { tool: "submit_result", args: answer as Record<string, unknown> },
    });
    const job = (
      plan: FakeAcpPlan,
      input: Partial<AgentArgsInput> = {},
      opts: { timeoutMs?: number; signal?: AbortSignal } = {},
    ) => ({
      cli: agent.cli,
      cwd: dir,
      prompt: "conformance prompt",
      timeoutMs: opts.timeoutMs ?? 10_000,
      ...(opts.signal ? { signal: opts.signal } : {}),
      env: fakeAcpEnv(plan, join(dir, "log.jsonl")),
      input: {
        access: "read-only" as const,
        isolated: true,
        budgetUsd: 1,
        sessionId: SESSION_ID,
        model: null,
        defaultBranch: "main",
        ...input,
      },
    });
    const structured = (plan: FakeAcpPlan) =>
      runStructured({
        executor,
        driver,
        ...job(plan, { outputSchema: OUTPUT_SCHEMA }),
        input: { ...job(plan).input, outputSchema: OUTPUT_SCHEMA },
        schema: OutputShape,
        what: "conformance",
      });

    it("answers, and keeps no session to link", async () => {
      const streamed: string[] = [];
      const outcome = await executor.run(driver, {
        ...job({ turns: [[{ say: "done" }]] }),
        onSessionId: (id) => streamed.push(id),
      });
      expect(outcome).toMatchObject({
        ok: true,
        result: "done",
        sessionId: null,
      });
      expect(streamed).toEqual([]);
    });

    it("structured output: valid", async () => {
      expect((await structured({ turns: [[submit({ answer: "ok" })]] })).output).toEqual({ answer: "ok" });
    });

    it("structured output: invalid or wrong shape fails", async () => {
      // The board refuses the call, so nothing is handed in, even after the second chance.
      await expect(
        structured({
          turns: [[submit({ answer: 42 })], [submit("not json")]],
        }),
      ).rejects.toThrow("handing in its answer");
    });

    it("structured output: missing fails", async () => {
      const outcome = await executor.run(
        driver,
        job({ turns: [[{ say: "plain text only" }]] }, { outputSchema: OUTPUT_SCHEMA }),
      );
      expect(outcome.ok).toBe(false);
      expect(outcome.error).toBeTruthy();
    });

    it("structured output: duplicate resolves to the last valid output", async () => {
      const outcome = await executor.run(
        driver,
        job(
          {
            turns: [[submit({ answer: "first" }), submit({ answer: "second" })]],
          },
          { outputSchema: OUTPUT_SCHEMA },
        ),
      );
      expect(outcome).toMatchObject({
        ok: true,
        output: { answer: "second" },
      });
    });

    it("no tools: answers with nothing to read", async () => {
      const outcome = await executor.run(
        driver,
        job({ turns: [[{ say: "digest" }]] }, { access: "none", isolated: false }),
      );
      expect(outcome).toMatchObject({ ok: true, result: "digest" });
    });

    it("abort stops a running agent and rejects with the signal's reason", async () => {
      const readyFile = join(dir, `ready-${Date.now()}.txt`);
      const stop = new AbortController();
      const running = executor.run(
        driver,
        job({ readyFile, turns: [[{ hang: true }]] }, {}, { signal: stop.signal, timeoutMs: 30_000 }),
      );
      await expect.poll(() => existsSync(readyFile), { timeout: 5_000 }).toBe(true);
      stop.abort(new Error("aborted by conformance suite"));
      await expect(running).rejects.toThrow("aborted by conformance suite");
    });

    it("timeout stops a hung agent and rejects naming the driver", async () => {
      await expect(executor.run(driver, job({ turns: [[{ hang: true }]] }, {}, { timeoutMs: 300 }))).rejects.toThrow(
        `${driver.label} didn't finish within`,
      );
    });

    it("early exit (non-zero, or mid-turn) never succeeds", async () => {
      await expect(executor.run(driver, job({ exitAtStart: 1, turns: [] }))).rejects.toThrow("exited with code 1");
      const partial = await executor.run(driver, job({ turns: [[{ say: "half" }, { exit: 0 }]] }));
      expect(partial.ok).toBe(false);
      expect(partial.error).toBeTruthy();
    });

    it("bad model fails with the model's error", async () => {
      const outcome = await executor.run(driver, job({ badModel: BAD_MODEL, turns: [] }, { model: BAD_MODEL }));
      expect(outcome.ok).toBe(false);
      expect(outcome.error).toContain(BAD_MODEL);
    });
  });
});

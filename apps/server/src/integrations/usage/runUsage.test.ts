import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { acpTurnUsage, claudeRunUsage, codexRunUsage, usedModel } from "./runUsage.ts";
import { tokens } from "./usageFiles.ts";

describe("run usage", () => {
  it("reads Claude Code's tokens per model, splitting cache writes by lifetime for a one-model run", () => {
    const result = {
      usage: { cache_creation: { ephemeral_5m_input_tokens: 10, ephemeral_1h_input_tokens: 30 } },
      modelUsage: {
        "claude-sonnet-5-5": {
          inputTokens: 5,
          outputTokens: 7,
          cacheReadInputTokens: 100,
          cacheCreationInputTokens: 40,
          costUSD: 0.01,
        },
      },
    };
    expect(claudeRunUsage(result)).toEqual([
      {
        model: "claude-sonnet-5-5",
        tokens: tokens({ input: 5, output: 7, cacheRead: 100, cacheWrite5m: 10, cacheWrite1h: 30 }),
      },
    ]);
  });

  it("keeps several models apart, their writes as 5-minute ones, and falls back to the top-level usage", () => {
    const two = claudeRunUsage({
      modelUsage: { a: { inputTokens: 1, cacheCreationInputTokens: 4 }, b: { outputTokens: 2 } },
    });
    expect(two.map((u) => [u.model, u.tokens.cacheWrite5m, u.tokens.output])).toEqual([
      ["a", 4, 0],
      ["b", 0, 2],
    ]);
    expect(claudeRunUsage({ usage: { input_tokens: 3, cache_creation_input_tokens: 2 } })).toEqual([
      { model: null, tokens: tokens({ input: 3, cacheWrite5m: 2 }) },
    ]);
    expect(claudeRunUsage({ result: "x" })).toEqual([]);
  });

  it("sums Codex's turns", () => {
    const turn = (input: number) =>
      JSON.stringify({
        type: "turn.completed",
        usage: { input_tokens: input, cached_input_tokens: 10, output_tokens: 1 },
      });
    expect(codexRunUsage(`${turn(30)}\nnoise\n${turn(20)}\n`)).toEqual([
      { model: null, tokens: tokens({ input: 30, output: 2, cacheRead: 20 }) },
    ]);
    expect(codexRunUsage("")).toEqual([]);
  });

  it("reads an ACP turn's usage as agy reports it: input without the cached reads, output with the thinking", () => {
    const results = (name: string) =>
      readFileSync(join(import.meta.dirname, "..", "fixtures", "antigravity", name), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { dir: string; msg: { id?: number; result?: { stopReason?: string } } })
        .filter((e) => e.dir === "in" && e.msg.result?.stopReason)
        .map((e) => e.msg.result);
    expect(results("acp-usage-two-turns.jsonl").map(acpTurnUsage)).toEqual([
      tokens({ input: 17335, output: 40 }),
      tokens({ input: 2184, output: 75, cacheRead: 15278 }),
    ]);
    expect(results("acp-usage-two-turns-claude.jsonl").map(acpTurnUsage)).toEqual([
      tokens({ input: 12485, output: 4, cacheRead: 8688 }),
      tokens({ input: 7561, output: 17, cacheRead: 13716 }),
    ]);
    expect(acpTurnUsage({ usage: { cachedWriteTokens: 9 } })).toEqual(tokens({ cacheWrite5m: 9 }));
    expect(acpTurnUsage({ stopReason: "end_turn" })).toBeNull();
    expect(acpTurnUsage(null)).toBeNull();
  });
});

describe("the model a run used", () => {
  const used = (...models: (string | null)[]) => models.map((model) => ({ model }));

  it("is the one that carries the asked name, whatever small model ran beside it", () => {
    const both = used("claude-haiku-5-5", "claude-opus-5-5");
    expect(usedModel("opus", both)).toBe("claude-opus-5-5");
    expect(usedModel("opus[1m]", both)).toBe("claude-opus-5-5");
    expect(usedModel("claude-opus-5-5", used("claude-opus-5-5-20260901", "claude-haiku-5-5"))).toBe(
      "claude-opus-5-5-20260901",
    );
    expect(usedModel("claude-opus-5", used("claude-opus-5", "claude-opus-5-5"))).toBe("claude-opus-5");
  });

  it("is unknown when the output names none, another one, or two that fit", () => {
    expect(usedModel("gpt-5.5", used(null))).toBeNull();
    expect(usedModel("opus", [])).toBeNull();
    expect(usedModel("opus", used("claude-haiku-5-5"))).toBeNull();
    expect(usedModel("opus", used("claude-opus-5-5", "claude-opus-4-8"))).toBeNull();
    expect(usedModel(null, used("claude-opus-5-5"))).toBeNull();
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWindowRecovery, type RecoveryAnswer, type RecoveryQuestion } from "./windowRecovery.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

function setUp() {
  const state = { quitting: false, shown: true };
  const questions: { question: RecoveryQuestion; signal: AbortSignal; answer: (a: RecoveryAnswer) => Promise<void> }[] =
    [];
  const deps = {
    quitting: () => state.quitting,
    shown: () => state.shown,
    log: vi.fn<(what: string) => void>(),
    reload: vi.fn<() => void>(),
    endPage: vi.fn<() => void>(() => recovery.gone("killed", 9)),
    openLogs: vi.fn<() => void>(),
    ask: (question: RecoveryQuestion, signal: AbortSignal) =>
      new Promise<RecoveryAnswer>((resolve) => {
        // Electron closes an aborted dialog as if it was cancelled, which answers with its first button.
        signal.addEventListener("abort", () => resolve(question === "crashed" ? "reload" : "wait"));
        questions.push({
          question,
          signal,
          answer: async (answer) => {
            resolve(answer);
            await vi.advanceTimersByTimeAsync(0);
          },
        });
      }),
  };
  const recovery = createWindowRecovery(deps);
  const crash = (times = 1) => {
    for (let i = 0; i < times; i++) recovery.gone("crashed", 5);
  };
  /** The questions still open. */
  const open = () => questions.filter(({ signal }) => !signal.aborted).map(({ question }) => question);
  return { state, deps, recovery, questions, crash, open };
}

describe("a page that crashes", () => {
  it("reloads twice, then asks, and counts again after Reload", async () => {
    const { deps, questions, crash } = setUp();
    crash(2);
    expect(deps.reload).toHaveBeenCalledTimes(2);
    expect(questions).toHaveLength(0);
    crash();
    expect(deps.reload).toHaveBeenCalledTimes(2);
    expect(questions.map(({ question }) => question)).toEqual(["crashed"]);
    expect(deps.log).toHaveBeenCalledTimes(3);

    await questions[0]!.answer("reload");
    expect(deps.reload).toHaveBeenCalledTimes(3);
    crash(2);
    expect(deps.reload).toHaveBeenCalledTimes(5);
    crash();
    expect(questions).toHaveLength(2);
  });
});

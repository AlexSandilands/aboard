import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HANG_MS,
  WAIT_AGAIN_MS,
  createWindowRecovery,
  type RecoveryAnswer,
  type RecoveryQuestion,
} from "./windowRecovery.ts";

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

  it("asks again once the log folder opened", async () => {
    const { deps, questions, crash } = setUp();
    crash(3);
    await questions[0]!.answer("open-logs");
    expect(deps.openLogs).toHaveBeenCalledOnce();
    expect(questions).toHaveLength(2);
    await questions[1]!.answer("reload");
    expect(deps.reload).toHaveBeenCalledTimes(3);
  });

  it("waits with the question until the window is shown", () => {
    const { state, recovery, questions, crash } = setUp();
    state.shown = false;
    crash(3);
    expect(questions).toHaveLength(0);
    state.shown = true;
    recovery.onShown();
    recovery.onShown();
    expect(questions).toHaveLength(1);
  });

  it("drops the question, open or waiting, when a page loads some other way", async () => {
    const { state, deps, recovery, questions, crash, open } = setUp();
    crash(3);
    recovery.onLoaded();
    await vi.advanceTimersByTimeAsync(0);
    expect(open()).toEqual([]);
    expect(deps.reload).toHaveBeenCalledTimes(2);

    state.shown = false;
    crash();
    recovery.onLoaded();
    state.shown = true;
    recovery.onShown();
    expect(questions).toHaveLength(1);
  });

  it("does nothing while quitting, and closes the question", async () => {
    const { state, deps, recovery, crash, open } = setUp();
    crash(3);
    state.quitting = true;
    recovery.stop();
    await vi.advanceTimersByTimeAsync(0);
    crash();
    recovery.unresponsive();
    recovery.onShown();
    await vi.advanceTimersByTimeAsync(HANG_MS);
    expect(open()).toEqual([]);
    expect(deps.reload).toHaveBeenCalledTimes(2);
    expect(deps.log).toHaveBeenCalledTimes(3);
  });
});

describe("a window that stops responding", () => {
  it("asks at once while shown", async () => {
    const { recovery, open } = setUp();
    recovery.unresponsive();
    await vi.advanceTimersByTimeAsync(0);
    expect(open()).toEqual(["hung"]);
  });

  it("drops the question when it recovers", async () => {
    const { deps, recovery, questions, open } = setUp();
    recovery.unresponsive();
    await vi.advanceTimersByTimeAsync(HANG_MS);
    recovery.responsive();
    await vi.advanceTimersByTimeAsync(WAIT_AGAIN_MS);
    expect(open()).toEqual([]);
    expect(questions).toHaveLength(1);
    expect(deps.endPage).not.toHaveBeenCalled();
  });

  it("asks about a hidden window some time after it is shown, unless it recovers first", async () => {
    const { state, recovery, open } = setUp();
    state.shown = false;
    recovery.unresponsive();
    await vi.advanceTimersByTimeAsync(HANG_MS * 2);
    state.shown = true;
    recovery.onShown();
    await vi.advanceTimersByTimeAsync(HANG_MS - 1);
    recovery.responsive();
    await vi.advanceTimersByTimeAsync(HANG_MS);
    expect(open()).toEqual([]);

    state.shown = false;
    recovery.unresponsive();
    state.shown = true;
    recovery.onShown();
    await vi.advanceTimersByTimeAsync(HANG_MS / 2);
    state.shown = false;
    recovery.onHidden();
    await vi.advanceTimersByTimeAsync(HANG_MS);
    expect(open()).toEqual([]);
    state.shown = true;
    recovery.onShown();
    await vi.advanceTimersByTimeAsync(HANG_MS);
    expect(open()).toEqual(["hung"]);
  });

  it("ends and reloads the page on Reload, which is no crash", async () => {
    const { deps, recovery, questions, crash } = setUp();
    crash(2);
    recovery.unresponsive();
    await vi.advanceTimersByTimeAsync(HANG_MS);
    await questions[0]!.answer("reload");
    expect(deps.endPage).toHaveBeenCalledOnce();
    expect(deps.reload).toHaveBeenCalledTimes(3);
    crash();
    expect(deps.reload).toHaveBeenCalledTimes(4);
  });

  it("asks again a minute after Wait, also when hidden and shown meanwhile", async () => {
    const { deps, recovery, questions } = setUp();
    recovery.unresponsive();
    await vi.advanceTimersByTimeAsync(0);
    await questions[0]!.answer("wait");
    recovery.onHidden();
    recovery.onShown();
    await vi.advanceTimersByTimeAsync(WAIT_AGAIN_MS - 1);
    expect(questions).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(questions).toHaveLength(2);
    expect(deps.endPage).not.toHaveBeenCalled();
  });

  it("gives way to a crash", async () => {
    const { deps, recovery, crash, open } = setUp();
    recovery.unresponsive();
    await vi.advanceTimersByTimeAsync(HANG_MS);
    crash();
    expect(open()).toEqual([]);
    expect(deps.reload).toHaveBeenCalledOnce();
  });
});

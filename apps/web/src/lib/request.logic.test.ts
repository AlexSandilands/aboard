import { describe, expect, it } from "vitest";
import { cancelIfClosed, clearSettledError, currentAnswer, readState } from "./request.logic";

const request = (isPending: boolean, isError: boolean) => {
  const calls = { reset: 0 };
  return {
    isPending,
    isError,
    reset: () => {
      calls.reset++;
    },
    calls,
  };
};

describe("clearSettledError", () => {
  // code-web-astra F7, F11, F12: an edit during "Starting…" reset the request and let a second one go.
  it("leaves a request that is still running alone", () => {
    const pending = request(true, false);
    clearSettledError(pending);
    expect(pending.calls.reset).toBe(0);
  });

  it("clears a failed request's error", () => {
    const failed = request(false, true);
    clearSettledError(failed);
    expect(failed.calls.reset).toBe(1);
  });

  it("keeps a request that succeeded", () => {
    const done = request(false, false);
    clearSettledError(done);
    expect(done.calls.reset).toBe(0);
  });
});

describe("readState", () => {
  // code-web-astra F8: a 503 on the current move showed the start offer as if no move were running.
  it("tells a failed read apart from an empty answer", () => {
    expect(readState({ data: undefined, error: new Error("503") })).toBe("failed");
    expect(readState({ data: {}, error: null })).toBe("known");
    expect(readState({ data: undefined, error: null })).toBe("loading");
  });

  it("keeps an earlier answer when reading it again fails", () => {
    expect(readState({ data: { move: null }, error: new Error("503") })).toBe("known");
  });
});

describe("currentAnswer", () => {
  // code-web-astra F9: a project move stayed enabled from a cached preview after the new one failed.
  it("refuses a cached answer once reading it again failed", () => {
    expect(currentAnswer({ data: { ok: true }, error: new Error("409"), isFetching: false })).toBe(false);
  });

  it("waits while it is read again", () => {
    expect(currentAnswer({ data: { ok: true }, error: null, isFetching: true })).toBe(false);
  });

  it("takes a fresh answer", () => {
    expect(currentAnswer({ data: { ok: true }, error: null, isFetching: false })).toBe(true);
  });
});

describe("cancelIfClosed", () => {
  // code-web-astra F13: Cancel before the code arrived left it valid.
  it("cancels a code whose window was closed before it arrived", async () => {
    const cancelled: string[] = [];
    let open = true;
    const made = new Promise<{ id: string }>((resolve) => setTimeout(() => resolve({ id: "c1" }), 1));
    const pending = cancelIfClosed(
      made,
      () => open,
      async (id) => void cancelled.push(id),
    );
    open = false;
    await pending;
    expect(cancelled).toEqual(["c1"]);
  });

  it("keeps a code the window still shows", async () => {
    const cancelled: string[] = [];
    await cancelIfClosed(
      Promise.resolve({ id: "c1" }),
      () => true,
      async (id) => void cancelled.push(id),
    );
    expect(cancelled).toEqual([]);
  });
});

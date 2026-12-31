import { afterEach, describe, expect, it, vi } from "vitest";
import { createClient } from "./client.ts";
import { removeHomes, testCli } from "./testCli.ts";

afterEach(() => {
  vi.useRealTimers();
  removeHomes();
});

describe("asking Cortex", () => {
  /** Never answers: it only ends when it is stopped, as `fetch` does. */
  const silent = ((_url, init) =>
    new Promise((_, reject) => {
      init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason as Error));
    })) as typeof fetch;

  it("leaves no timer behind after Ctrl-C, which would keep the command line from ending", async () => {
    vi.useFakeTimers();
    const t = testCli({ fetch: silent });
    const client = createClient(t.cli, { url: "http://cortex.test", key: null, agent: null, via: "cortex" });
    const looking = client.look("abc", 25);
    const sending = client.sendPart("abc", 0, new Uint8Array(1));
    expect(vi.getTimerCount()).toBe(2);
    t.interrupt();
    await expect(looking).rejects.toMatchObject({ code: "INTERRUPTED" });
    await expect(sending).rejects.toMatchObject({ code: "INTERRUPTED" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives up on one that doesn't answer", async () => {
    vi.useFakeTimers();
    const t = testCli({ fetch: silent });
    const client = createClient(t.cli, { url: "http://cortex.test", key: null, agent: null, via: "cortex" });
    const looking = client.look("abc").catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(await looking).toMatchObject({ code: "UNREACHABLE", message: expect.stringContaining("in time") });
  });
});

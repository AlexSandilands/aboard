import { describe, expect, it } from "vitest";
import { cortexBusy, createFirstRunChoice, createServiceWatch, holdRunner } from "./keepConnected.logic.ts";
import type { TurnedOn } from "./keepConnected.ts";

const answering =
  (status: number, body: unknown = {}) =>
  async () =>
    Response.json(body, { status });
const failing = (message: string) => async () => Promise.reject(new Error(message));
const REFUSED = "net::ERR_CONNECTION_REFUSED";

describe("what still runs", () => {
  it("is what the runner says, and nothing only when none listens", async () => {
    const hold = (fetch: () => Promise<Response>) => holdRunner(fetch, "http://127.0.0.1:1/api/hold", 1000);
    expect(await hold(answering(200, { work: 2, agents: 1, updating: false }))).toEqual({ work: 2, agents: 1 });
    expect(await hold(answering(200, { work: 0, agents: 0, updating: true }))).toBe("updating");
    expect(await hold(failing(REFUSED))).toBe("gone");
    expect(await hold(answering(404))).toBe("tooOld");
    // Each of these may be a runner at work.
    await expect(hold(answering(500))).rejects.toThrow("500");
    await expect(hold(failing("net::ERR_TIMED_OUT"))).rejects.toThrow("TIMED_OUT");
  });

  it("is what Cortex says of itself, where it can", async () => {
    const busy = (fetch: () => Promise<Response>) => cortexBusy(fetch, "http://127.0.0.1:1/api/cortex-busy", 1000);
    const moving = { why: "The server is moving.", passes: false };
    expect(await busy(answering(200, { busy: moving, work: 0 }))).toEqual({ busy: moving, work: 0 });
    expect(await busy(answering(200, { busy: null, work: 2 }))).toEqual({ busy: null, work: 2 });
    expect(await busy(answering(404))).toBeNull();
    expect(await busy(failing(REFUSED))).toBeNull();
    await expect(busy(answering(500))).rejects.toThrow("500");
  });
});

describe("the first run's choice", () => {
  function choice(turnOn: () => Promise<TurnedOn>) {
    const now = { wanted: false, ready: true, joined: true, tries: 0 };
    const first = createFirstRunChoice({
      wanted: () => now.wanted,
      save: (wanted) => (now.wanted = wanted),
      ready: () => now.ready,
      joined: async () => now.joined,
      turnOn: () => {
        now.tries += 1;
        return turnOn();
      },
    });
    return { now, first };
  }

  it("waits until this computer has joined, and is tried once", async () => {
    for (const outcome of ["on", "failed", "cancelled"] as const) {
      const { now, first } = choice(async () => outcome);
      await first.tick();
      first.chosen(true);
      now.joined = false;
      await first.tick();
      expect(now).toMatchObject({ tries: 0, wanted: true });
      now.joined = true;
      await first.tick();
      await first.tick();
      expect(now).toMatchObject({ tries: 1, wanted: false });
    }
  });

  it("is still to be done when the app itself took it back, for an update or a quit", async () => {
    const { now, first } = choice(async () => "interrupted");
    first.chosen(true);
    await first.tick();
    expect(now.wanted).toBe(true);
    now.ready = false;
    await first.tick();
    expect(now.tries).toBe(1);
  });

  it("isn't lost to an older one that ends after it was made again", async () => {
    let end = (_outcome: TurnedOn) => {};
    const { now, first } = choice(() => new Promise((resolve) => (end = resolve)));
    first.chosen(true);
    const older = first.tick();
    await new Promise((resolve) => setImmediate(resolve));
    first.chosen(true);
    end("failed");
    await older;
    expect(now.wanted).toBe(true);
  });
});

describe("a service switched off outside the app", () => {
  function watching(answers: boolean[]) {
    const now = { server: { url: "http://127.0.0.1:1" } as { url: string } | null, replaced: 0 };
    const look = createServiceWatch({
      attached: () => now.server,
      answers: async () => answers.shift() ?? false,
      replace: async () => void (now.replaced += 1),
    });
    return { now, look };
  }

  it("is replaced once its server hasn't answered twice in a row", async () => {
    const { now, look } = watching([false, true, false, false]);
    for (const replaced of [0, 0, 0, 1]) {
      await look();
      expect(now.replaced).toBe(replaced);
    }
  });

  it("is left alone when it was switched on again, or the app has another server since", async () => {
    const { now, look } = watching([]);
    await look();
    const { server } = now;
    now.server = null;
    await look();
    now.server = server;
    await look();
    expect(now.replaced).toBe(0);
    const looking = look();
    now.server = { url: server!.url };
    await looking;
    expect(now.replaced).toBe(0);
  });
});

import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { loadPage } from "./pageLoad.ts";

const URL = "https://board.example.com/b/work0001/";

function setup() {
  const events = new EventEmitter();
  let settle: { resolve: () => void; reject: (error: unknown) => void } | null = null;
  const failed = (code: string) => settle!.reject(Object.assign(new Error(`${code} (-1) loading '${URL}'`), { code }));
  let stops = 0;
  const page = Object.assign(events, {
    loadURL: () => new Promise<void>((resolve, reject) => (settle = { resolve, reject })),
    stop: () => {
      stops++;
      failed("ERR_ABORTED");
    },
  });
  return {
    events,
    load: loadPage(page, URL, 30),
    navigated: (status: number) => events.emit("did-navigate", {}, URL, status),
    loaded: () => settle!.resolve(),
    failed,
    stops: () => stops,
  };
}

describe("loading a page", () => {
  it("is done once the page is there, and listens no longer", async () => {
    const { load, navigated, loaded, events } = setup();
    navigated(200);
    loaded();
    expect(await load).toEqual({ outcome: "loaded" });
    expect(events.listenerCount("did-navigate")).toBe(0);
  });

  it("fails when the server can't be reached, or answers with an error page", async () => {
    const unreachable = setup();
    unreachable.failed("ERR_CONNECTION_REFUSED");
    expect(await unreachable.load).toMatchObject({
      outcome: "failed",
      error: expect.stringContaining("ERR_CONNECTION_REFUSED"),
    });
    const broken = setup();
    broken.navigated(502);
    broken.loaded();
    expect(await broken.load).toEqual({ outcome: "failed", error: "HTTP 502" });
    // The app puts its own page there at once, which cuts the error's short.
    const covered = setup();
    covered.navigated(502);
    covered.failed("ERR_ABORTED");
    expect(await covered.load).toEqual({ outcome: "failed", error: "HTTP 502" });
  });

  it("tells one that another page replaced", async () => {
    const replaced = setup();
    replaced.failed("ERR_ABORTED");
    expect(await replaced.load).toEqual({ outcome: "replaced" });
  });

  it("calls off one whose page doesn't come in time, and lets one that is there go on", async () => {
    const slow = setup();
    expect(await slow.load).toEqual({ outcome: "stopped" });
    expect(slow.stops()).toBe(1);
    const half = setup();
    half.navigated(200);
    expect(await half.load).toEqual({ outcome: "loading" });
    expect(half.stops()).toBe(0);
  });
});

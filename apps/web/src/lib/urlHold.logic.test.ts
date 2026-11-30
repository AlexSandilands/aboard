import { describe, expect, it } from "vitest";
import { whenReady, wrapUrlWrites } from "./urlHold.logic";

/** A fake History that records the URLs written, and a timer whose callbacks run when the test says. */
function setup() {
  const written: string[] = [];
  const history = {
    pushState: (_data: unknown, _unused: string, url?: string | URL | null) => void written.push(`push ${url}`),
    replaceState: (_data: unknown, _unused: string, url?: string | URL | null) => void written.push(`replace ${url}`),
  };
  const timers: Array<() => void> = [];
  const hold = wrapUrlWrites(history, (run) => timers.push(run));
  return { written, history, timers, hold };
}

describe("wrapUrlWrites", () => {
  it("writes straight through when nothing holds", () => {
    const { written, history } = setup();
    history.pushState(null, "", "/?task=1");
    history.replaceState(null, "", "/");
    expect(written).toEqual(["push /?task=1", "replace /"]);
  });

  it("holds writes until release, then makes them in order", () => {
    const { written, history, hold } = setup();
    hold.hold(1000);
    history.pushState(null, "", "/?task=1");
    history.replaceState(null, "", "/?task=1&x=1");
    expect(written).toEqual([]);
    hold.release();
    expect(written).toEqual(["push /?task=1", "replace /?task=1&x=1"]);
    history.pushState(null, "", "/");
    expect(written).toHaveLength(3);
  });

  it("releases on its own once the time is up", () => {
    const { written, history, timers, hold } = setup();
    hold.hold(1000);
    history.pushState(null, "", "/?task=1");
    timers[0]!();
    expect(written).toEqual(["push /?task=1"]);
  });

  it("doesn't let an earlier hold's timer end a later hold", () => {
    const { written, history, timers, hold } = setup();
    hold.hold(1000);
    hold.release();
    hold.hold(1000);
    history.pushState(null, "", "/?task=2");
    timers[0]!();
    expect(written).toEqual([]);
    timers[1]!();
    expect(written).toEqual(["push /?task=2"]);
  });

  it("forgets held writes when dropped", () => {
    const { written, history, hold } = setup();
    hold.hold(1000);
    history.pushState(null, "", "/?task=1");
    hold.drop();
    hold.release();
    expect(written).toEqual([]);
    history.pushState(null, "", "/");
    expect(written).toEqual(["push /"]);
  });
});

/** A transition whose `ready` the test settles. */
function transition() {
  let settle!: (ok: boolean) => void;
  const ready = new Promise<void>(
    (resolve, reject) => (settle = (ok) => (ok ? resolve() : reject(new Error("skipped")))),
  );
  return { ready, settle };
}
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("whenReady", () => {
  it("calls back once the transition is ready, or skipped with none running after it", async () => {
    for (const ok of [true, false]) {
      const t = transition();
      let done = 0;
      whenReady(
        t,
        () => null,
        () => done++,
      );
      await flush();
      expect(done).toBe(0);
      t.settle(ok);
      await flush();
      expect(done).toBe(1);
    }
  });

  it("waits for the transition that skipped it to be ready", async () => {
    const first = transition();
    const second = transition();
    let active: ReturnType<typeof transition> | null = first;
    let done = 0;
    whenReady(
      first,
      () => active,
      () => done++,
    );
    // The second starts over the first, which is skipped while the second still captures its snapshots.
    active = second;
    first.settle(false);
    await flush();
    expect(done).toBe(0);
    second.settle(true);
    await flush();
    expect(done).toBe(1);
  });
});

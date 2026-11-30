import { describe, expect, it } from "vitest";
import { wrapUrlWrites } from "./urlHold.logic";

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

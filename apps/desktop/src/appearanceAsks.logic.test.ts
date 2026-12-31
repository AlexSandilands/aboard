import type { DesktopAppearanceAnswer, DesktopPageAnswer } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { createAppearanceAsks } from "./appearanceAsks.logic.ts";

const ask = (id: string, until = 100) => ({ id, ask: { command: "app theme" as const, args: {} }, until });
const NO: DesktopAppearanceAnswer = { ok: false, error: "no" };

function setup() {
  const answers: DesktopPageAnswer[] = [];
  let now = 0;
  const asks = createAppearanceAsks(
    (answer) => answers.push(answer),
    () => now,
  );
  return { asks, answers, at: (time: number) => (now = time) };
}

describe("asks for the page's look", () => {
  it("keeps those from before the page listens, each once", () => {
    const { asks, answers } = setup();
    asks.asked(ask("a"));
    asks.asked(ask("b"));
    asks.asked(ask("a"));
    expect(answers).toEqual([]);
    asks.listen(() => NO);
    asks.asked(ask("c"));
    expect(answers.map(({ id }) => id)).toEqual(["a", "b", "c"]);
  });

  it("does nothing for one that is too old, so nothing changes after the command gave up", () => {
    const { asks, answers, at } = setup();
    let heard = 0;
    asks.asked(ask("a"));
    at(101);
    asks.listen(() => {
      heard++;
      return NO;
    });
    asks.asked(ask("b"));
    expect([heard, answers.length]).toEqual([0, 0]);
  });

  it("answers for a page that throws, and stops when it no longer listens", () => {
    const { asks, answers } = setup();
    const stop = asks.listen(() => {
      throw new Error("storage is full");
    });
    asks.asked(ask("a"));
    expect(answers).toEqual([{ id: "a", answer: { ok: false, error: "storage is full" } }]);
    stop();
    asks.asked(ask("b"));
    expect(answers).toHaveLength(1);
  });
});

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createLeaving } from "./leaving.logic";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

function setup() {
  let blocks = 0;
  const leaving = createLeaving(() => {
    blocks++;
    return () => {
      blocks--;
    };
  }, 1_000);
  return { ...leaving, blocks: () => blocks };
}

it("takes input again by itself when the app is never heard from", () => {
  const { leave, blocks } = setup();
  leave();
  vi.advanceTimersByTime(999);
  expect(blocks()).toBe(1);
  vi.advanceTimersByTime(1);
  expect(blocks()).toBe(0);
});

it("blocks once, however often it is asked, and starts the wait again", () => {
  const { leave, stay, blocks } = setup();
  leave();
  vi.advanceTimersByTime(900);
  leave();
  vi.advanceTimersByTime(900);
  expect(blocks()).toBe(1);
  stay();
  stay();
  expect(blocks()).toBe(0);
});

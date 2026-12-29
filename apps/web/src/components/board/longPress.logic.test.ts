import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLongPress, LONG_PRESS_MS, MOVED_PX } from "./longPress.logic";

const at = { x: 100, y: 200 };
const onCard = { inCard: true, onControl: false };

describe("a long press on a card", () => {
  const picks = vi.fn<() => void>();
  beforeEach(() => {
    vi.useFakeTimers();
    picks.mockClear();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("picks once while the finger is still down, and takes the click after it", () => {
    const press = createLongPress();
    press.start([at], onCard, picks);
    vi.advanceTimersByTime(LONG_PRESS_MS - 1);
    expect(picks).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(picks).toHaveBeenCalledTimes(1);
    expect(press.end()).toBe(true);
    expect(press.end()).toBe(false);
  });

  it("leaves a tap its click", () => {
    const press = createLongPress();
    press.start([at], onCard, picks);
    vi.advanceTimersByTime(LONG_PRESS_MS - 1);
    expect(press.end()).toBe(false);
    vi.runAllTimers();
    expect(picks).not.toHaveBeenCalled();
  });

  it("doesn't pick while scrolling, but allows for an unsteady finger", () => {
    const press = createLongPress();
    press.start([at], onCard, picks);
    press.move({ x: at.x, y: at.y + MOVED_PX + 1 });
    vi.runAllTimers();
    expect(picks).not.toHaveBeenCalled();
    expect(press.end()).toBe(false);

    press.start([at], onCard, picks);
    press.move({ x: at.x + MOVED_PX, y: at.y });
    vi.runAllTimers();
    expect(picks).toHaveBeenCalledTimes(1);
  });

  it("still takes the click when the finger moves after it picked", () => {
    const press = createLongPress();
    press.start([at], onCard, picks);
    vi.runAllTimers();
    press.move({ x: at.x + 50, y: at.y });
    expect(press.end()).toBe(true);
  });

  it("stops when the browser takes the touch over", () => {
    const press = createLongPress();
    press.start([at], onCard, picks);
    press.cancel();
    vi.runAllTimers();
    expect(picks).not.toHaveBeenCalled();
    expect(press.end()).toBe(false);
  });

  it("stops when a second finger comes down", () => {
    const press = createLongPress();
    press.start([at], onCard, picks);
    press.start([at, { x: 150, y: 200 }], onCard, picks);
    vi.runAllTimers();
    expect(picks).not.toHaveBeenCalled();
  });

  it("leaves a control in the card, and the card's open menu, their own press", () => {
    const press = createLongPress();
    press.start([at], { inCard: true, onControl: true }, picks);
    vi.runAllTimers();
    press.start([at], { inCard: false, onControl: false }, picks);
    vi.runAllTimers();
    expect(picks).not.toHaveBeenCalled();
    expect(press.end()).toBe(false);
  });

  it("keeps the menu shut for a finger, and opens it for a right-click", () => {
    const press = createLongPress();
    expect(press.keepsMenuShut(true)).toBe(false);
    expect(press.keepsMenuShut(false)).toBe(true);
    press.start([at], onCard, picks);
    expect(press.keepsMenuShut(true)).toBe(true);
    press.end();
    expect(press.keepsMenuShut(true)).toBe(false);
  });
});

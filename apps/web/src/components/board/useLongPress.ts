import { useEffect, useRef, type MouseEvent, type TouchEvent } from "react";

/** As long as the menu's own long press, which this stands in for. */
const LONG_PRESS_MS = 500;
/** A finger that has moved this far is scrolling. */
const MOVED_PX = 10;

/** What Base UI adds to the events of its parts: it leaves out its own handling of one it is called on. */
interface BaseUIEvent {
  preventBaseUIHandler?: () => void;
}

/**
 * Handlers for a context menu's trigger that make a finger's long press do something else than open the menu. A right-click
 * and the Menu key still open it.
 */
export function useLongPress(onLongPress: () => void) {
  const press = useRef<{ x: number; y: number; timer: number; done: boolean } | null>(null);
  const cancel = () => {
    if (press.current) window.clearTimeout(press.current.timer);
  };
  useEffect(() => cancel, []);
  return {
    onTouchStart: (event: TouchEvent & BaseUIEvent) => {
      event.preventBaseUIHandler?.();
      cancel();
      press.current = null;
      const touch = event.touches[0];
      // A control in the card has its own press, and so has its menu.
      if (event.touches.length !== 1 || !touch || !isInside(event) || isOwnControl(event)) return;
      const started = { x: touch.clientX, y: touch.clientY, timer: 0, done: false };
      started.timer = window.setTimeout(() => {
        started.done = true;
        onLongPress();
      }, LONG_PRESS_MS);
      press.current = started;
    },
    onTouchMove: (event: TouchEvent) => {
      const touch = event.touches[0];
      const from = press.current;
      if (!touch || !from) return;
      if (Math.hypot(touch.clientX - from.x, touch.clientY - from.y) > MOVED_PX) cancel();
    },
    onTouchEnd: (event: TouchEvent) => {
      cancel();
      // No click after it, which would open the task or take the pick back.
      if (press.current?.done) event.preventDefault();
      press.current = null;
    },
    onTouchCancel: () => {
      cancel();
      press.current = null;
    },
    // Android asks for a menu at a long press too, also at one in the card's open menu.
    onContextMenu: (event: MouseEvent & BaseUIEvent) => {
      if (!press.current && isInside(event)) return;
      event.preventDefault();
      event.preventBaseUIHandler?.();
    },
  };
}

/** Whether it happened in the card itself: React passes on what happens in a menu opened from it too. */
const isInside = (event: TouchEvent | MouseEvent) => event.currentTarget.contains(event.target as Node);
const isOwnControl = (event: TouchEvent) =>
  (event.target as Element).closest("a, button:not([data-row-title])") !== null;

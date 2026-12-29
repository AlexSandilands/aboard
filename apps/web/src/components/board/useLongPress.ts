import { useEffect, useState, type MouseEvent, type TouchEvent } from "react";
import { createLongPress } from "./longPress.logic";

/** What Base UI adds to the events of its parts: it leaves out its own handling of one it is called on. */
interface BaseUIEvent {
  preventBaseUIHandler?: () => void;
}

/**
 * Handlers for a context menu's trigger that make a finger's long press do something else than open the menu. A right-click
 * and the Menu key still open it.
 */
export function useLongPress(onLongPress: () => void) {
  const [press] = useState(createLongPress);
  useEffect(() => press.cancel, [press]);
  return {
    onTouchStart: (event: TouchEvent & BaseUIEvent) => {
      event.preventBaseUIHandler?.();
      press.start(
        Array.from(event.touches, pointOf),
        { inCard: isInside(event), onControl: isOwnControl(event) },
        onLongPress,
      );
    },
    onTouchMove: (event: TouchEvent) => {
      if (event.touches[0]) press.move(pointOf(event.touches[0]));
    },
    onTouchEnd: (event: TouchEvent) => {
      if (press.end()) event.preventDefault();
    },
    onTouchCancel: press.cancel,
    onContextMenu: (event: MouseEvent & BaseUIEvent) => {
      if (!press.keepsMenuShut(isInside(event))) return;
      event.preventDefault();
      event.preventBaseUIHandler?.();
    },
  };
}

const pointOf = (touch: { clientX: number; clientY: number }) => ({ x: touch.clientX, y: touch.clientY });
const isInside = (event: TouchEvent | MouseEvent) => event.currentTarget.contains(event.target as Node);
const isOwnControl = (event: TouchEvent) =>
  (event.target as Element).closest("a, button:not([data-row-title])") !== null;

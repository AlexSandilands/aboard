/** As long as the menu's own long press, which this stands in for. */
export const LONG_PRESS_MS = 500;
/** A finger that has moved this far is scrolling. */
export const MOVED_PX = 10;

interface Point {
  x: number;
  y: number;
}

/** Where an event happened: React passes on what happens in a menu opened from the card too. */
export interface PressedAt {
  /** In the card's own DOM, not in a menu opened from it. */
  inCard: boolean;
  /** On a control in the card, which has a press of its own. */
  onControl: boolean;
}

/** A finger on a card: when it has held long enough, and what that takes from the click and the menu that would follow. */
export function createLongPress() {
  let press: { from: Point; timer: ReturnType<typeof setTimeout>; done: boolean } | null = null;
  const stopTimer = () => {
    if (press) clearTimeout(press.timer);
  };
  const cancel = () => {
    stopTimer();
    press = null;
  };
  return {
    start: (touches: readonly Point[], { inCard, onControl }: PressedAt, onLongPress: () => void) => {
      cancel();
      const [from] = touches;
      if (!from || touches.length > 1 || !inCard || onControl) return;
      const started = {
        from,
        done: false,
        timer: setTimeout(() => {
          started.done = true;
          onLongPress();
        }, LONG_PRESS_MS),
      };
      press = started;
    },
    move: (to: Point) => {
      if (press && Math.hypot(to.x - press.from.x, to.y - press.from.y) > MOVED_PX) stopTimer();
    },
    /** True when it was held: no click may follow, which would open the task or take the pick back. */
    end: (): boolean => {
      const held = press?.done ?? false;
      cancel();
      return held;
    },
    cancel,
    /** Whether a menu asked for now stays shut: Android asks for one at a long press, also at one in the card's open menu. */
    keepsMenuShut: (inCard: boolean): boolean => press !== null || !inCard,
  };
}

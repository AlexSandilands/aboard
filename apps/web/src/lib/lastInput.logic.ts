export type LastInput = "pointer" | "keyboard";

/** What the rules need from a key press, so they can be tested without a DOM. */
export interface KeyPress {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  isComposing: boolean;
}

/** Where the key was pressed: a one-line field, one that takes line breaks, or anything else. */
export type KeyTarget = "line" | "multiline" | "other";

const MOVES = new Set(["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"]);

/**
 * Whether a key press means the user is finding their way by keyboard. Esc and shortcuts don't: they are pressed with
 * the mouse in hand too, and Esc is how a menu opened by mouse is often closed. Nor does writing in a text field.
 */
export function isKeyboardNavigation(press: KeyPress, target: KeyTarget, isMac = false): boolean {
  // Safari's way to every control, when plain Tab stops at text fields only. Elsewhere Alt+Tab changes window.
  if (isMac && press.key === "Tab" && press.altKey && !press.ctrlKey && !press.metaKey) return true;
  if (press.isComposing || press.ctrlKey || press.metaKey || press.altKey) return false;
  if (press.key === "Tab") return true;
  if (target === "multiline") return false;
  if (press.key === " ") return target === "other";
  return press.key === "Enter" || MOVES.has(press.key);
}

/**
 * The last input, and how focus came back to the page. The key that brings it back from the browser's own controls (or
 * from a frame in the page) is pressed out there, so the page gets the focus but never that key press.
 */
export class LastInputState {
  // The keyboard until a pointer is used, so focus is never hidden from someone who hasn't touched one.
  last: LastInput = "keyboard";
  /** Set while the focus is away, and until the first input after it is back: what had the focus in the page. */
  private left: { from: unknown; back: boolean } | null = null;

  constructor(private readonly isMac = false) {}

  pointerDown() {
    this.left = null;
    this.last = "pointer";
  }

  keyDown(press: KeyPress, target: KeyTarget) {
    this.left = null;
    if (isKeyboardNavigation(press, target, this.isMac)) this.last = "keyboard";
  }

  /** A Tab released here but pressed elsewhere moved the focus in, even onto the element that had it before. */
  keyUp(press: KeyPress) {
    if (this.left && press.key === "Tab" && isKeyboardNavigation(press, "other", this.isMac)) this.last = "keyboard";
    this.left = null;
  }

  leave(from: unknown) {
    this.left = { from, back: false };
  }

  /** Coming back to the window gives the focus to what had it. Anything else was reached by keyboard. */
  focus(target: unknown) {
    if (!this.left || this.left.back) return;
    this.left.back = true;
    if (target !== this.left.from) this.last = "keyboard";
  }
}

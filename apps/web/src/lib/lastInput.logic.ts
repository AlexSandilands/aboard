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
export function isKeyboardNavigation(press: KeyPress, target: KeyTarget): boolean {
  if (press.isComposing || press.ctrlKey || press.metaKey || press.altKey) return false;
  if (press.key === "Tab") return true;
  if (target === "multiline") return false;
  if (press.key === " ") return target === "other";
  return press.key === "Enter" || MOVES.has(press.key);
}

import { isKeyboardNavigation, type KeyTarget, type LastInput } from "./lastInput.logic";

// The keyboard until a pointer is used, so focus is never hidden from someone who hasn't touched one.
let lastInput: LastInput = "keyboard";

/** Inputs that are pressed or dragged, not written in. */
const CONTROL_TYPES = new Set(["button", "checkbox", "color", "file", "radio", "range", "reset", "submit"]);

function keyTarget(target: EventTarget | null): KeyTarget {
  if (!(target instanceof HTMLElement)) return "other";
  if (target.isContentEditable || target instanceof HTMLTextAreaElement) return "multiline";
  return target instanceof HTMLInputElement && !CONTROL_TYPES.has(target.type) ? "line" : "other";
}

/**
 * Marks the focused element when a pointer was used last, for the `focus-visible` variant in index.css. A text field is
 * never marked, so it always shows its focus. On the element rather than on `<html>`, which would restyle the whole
 * page at each change between mouse and keyboard: 30 ms on a board of 600 cards.
 */
function mark(element: Element | null) {
  if (!(element instanceof HTMLElement) || element === document.body) return;
  element.toggleAttribute("data-pointer-focus", lastInput === "pointer" && keyTarget(element) === "other");
}

function set(next: LastInput) {
  if (lastInput === next) return;
  lastInput = next;
  mark(document.activeElement);
}

/**
 * Remembers whether the user last used a pointer or the keyboard. The browser's own `:focus-visible` isn't enough: a
 * menu opened by mouse and closed with Esc hands focus back to its button as if the keyboard had put it there.
 */
export function trackLastInput(): void {
  // Capturing on the window, to know before any handler moves the focus.
  window.addEventListener("pointerdown", () => set("pointer"), { capture: true, passive: true });
  window.addEventListener(
    "keydown",
    (event) => {
      if (isKeyboardNavigation(event, keyTarget(event.target))) set("keyboard");
    },
    { capture: true, passive: true },
  );
  window.addEventListener("focusin", (event) => mark(event.target as Element | null), true);
  window.addEventListener(
    "focusout",
    (event) => {
      if (event.target instanceof Element) event.target.removeAttribute("data-pointer-focus");
    },
    true,
  );
}

/** Whether focus is the keyboard's, for what opens on focus. In styles, `focus-visible:` asks the same. */
export function isKeyboardFocus(element: Element): boolean {
  return lastInput === "keyboard" && element.matches(":focus-visible");
}

/** Whether the keyboard was used last, for focus events that don't say which element. */
export function usedKeyboardLast(): boolean {
  return lastInput === "keyboard";
}

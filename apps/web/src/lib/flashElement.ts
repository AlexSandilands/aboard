/** How long an element stays marked; the animations in `index.css` fade it over this time. */
const FLASH_MS = 1600;

const flashTimers = new WeakMap<HTMLElement, number>();

/** Marks `element` for a moment so the eye finds it after a jump (each class has its animation in `index.css`). */
export function flashElement(element: HTMLElement, className: "settings-flash" | "section-flash") {
  window.clearTimeout(flashTimers.get(element));
  element.classList.remove(className);
  // Reading a layout property restarts the animation when the same element is picked again.
  element.getBoundingClientRect();
  element.classList.add(className);
  flashTimers.set(
    element,
    window.setTimeout(() => element.classList.remove(className), FLASH_MS),
  );
}

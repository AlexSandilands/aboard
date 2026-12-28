import { useDndContext } from "@dnd-kit/core";
import { useEffect } from "react";

const KEYS = new Set(["Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]);

/** Only `code`, which is what dnd-kit reads: a dialog or menu goes by `key`, so it doesn't take this one for its own. */
const tellDrag = (code: string) => document.dispatchEvent(new KeyboardEvent("keydown", { code }));

/**
 * Goes inside a `DndContext` that can be in a dialog or menu. dnd-kit listens for keys at the document, where those let
 * neither Escape nor the arrow keys through; and Escape during a drag is for the drag, not for what is around it. A drag
 * whose list goes away is cancelled too.
 */
export function DragKeys() {
  const dragging = useDndContext().active !== null;
  useEffect(() => {
    if (!dragging) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.target === document || !KEYS.has(event.code)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      tellDrag(event.code);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      tellDrag("Escape");
    };
  }, [dragging]);
  return null;
}

import type { BoardMoveRefusal } from "@repo/contracts";
import { toastManager } from "~/components/ui/toast";
import { Callout } from "../fleet/parts";

// What the window that starts a move and the one that follows it share.

export const copy = (text: string) => {
  navigator.clipboard.writeText(text).then(
    () => toastManager.add({ type: "success", title: "Copied", description: text }),
    () => toastManager.add({ type: "error", title: "Couldn't copy it", description: text }),
  );
};

/** Why a move can't go on, each with what it is about. */
export const Refusals = ({ refusals }: { refusals: BoardMoveRefusal[] }) =>
  refusals.map((refusal) => (
    <Callout key={refusal.kind} tone="error">
      <p className="font-medium">{refusal.message}</p>
      {refusal.items.length > 0 ? (
        <details className="text-xs">
          <summary className="cursor-pointer">
            {refusal.items.length === 1 ? "1 item" : `${refusal.items.length} items`}
          </summary>
          <ul className="list-disc ps-5">
            {refusal.items.map((item) => (
              <li key={item} className="break-words">
                {item}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </Callout>
  ));

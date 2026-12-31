import { rowOf, type BoardMoveRefusal } from "@repo/contracts";
import { toastManager } from "~/components/ui/toast";
import { Callout } from "../fleet/parts";
import { FoldedList } from "../shell/FoldedList";
import { itemsLabel } from "../shell/foldedList.logic";

// What the window that starts a move and the one that follows it share.

export const copy = (text: string) => {
  navigator.clipboard.writeText(text).then(
    () => toastManager.add({ type: "success", title: "Copied", description: text }),
    () => toastManager.add({ type: "error", title: "Couldn't copy it", description: text }),
  );
};

/** What is in the way of a move, each with what it is about: a warning while the move only waits for it. */
export const Refusals = ({ refusals, tone }: { refusals: BoardMoveRefusal[]; tone: "warning" | "error" }) =>
  refusals.map((refusal) => (
    <Callout key={refusal.message} tone={tone}>
      <p className="font-medium">{refusal.message}</p>
      {refusal.items.length > 0 ? (
        <FoldedList
          label={itemsLabel(refusal.items.length)}
          about={refusal.message}
          groups={[{ rows: refusal.items.map(rowOf) }]}
        />
      ) : null}
    </Callout>
  ));

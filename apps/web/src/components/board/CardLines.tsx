import type { ReactNode } from "react";
import { cn } from "~/lib/utils";
import {
  type CardItem,
  type CardLayout,
  type CardPart,
  isLocked,
  isSpace,
  lineBoxes,
  shownLines,
} from "./cardLayout.logic";
import { CardRun } from "./CardRun";

/** Each part drawn, or nothing (null, false, "") when the card has no use for it now. */
export type CardPartNodes = Partial<Record<CardPart, ReactNode>>;

const shownBy = (parts: CardPartNodes) => (part: CardPart) => {
  const node = parts[part];
  return node !== undefined && node !== null && node !== false && node !== "";
};

/**
 * How each text gives up its room: the class says what it is at its narrowest, where the chips beside it start to go, and
 * what is left of it when they are all gone. An optional one is then drawn whole or not at all (`.card-fold`,
 * `.card-drop`); one that is always on keeps its mark, and the pull requests their Merge and Fix.
 */
const TEXT: Partial<Record<CardItem, string>> = {
  project: "card-fold [--narrowest:2.5rem]",
  machine: "card-fold [--narrowest:2.5rem]",
  // Labels are cut at the end, however little room there is.
  labels: "card-fold [--narrowest:0px]",
  progress: "card-drop",
  // Its chips wrap, so several PRs keep their actions.
  prs: "flex w-min max-w-max min-w-5.5 items-center",
  import: "flex basis-16 max-w-max min-w-3 items-center",
  archived: "flex basis-14 max-w-max min-w-7 items-center",
};

/** A card's title and the lines around it, each part where the layout has it. */
export function CardLines({
  layout,
  title,
  parts,
  kept,
  note,
}: {
  layout: CardLayout;
  title: string;
  parts: CardPartNodes;
  /** Chips a full line may not leave off now. They have to be narrow. */
  kept?: readonly CardPart[];
  /** Under the title, whatever the layout. */
  note?: ReactNode;
}) {
  const lines = shownLines(layout, shownBy(parts));
  const draw = (line: (typeof lines)[number]) =>
    line.blank ? (
      <div key={line.key} aria-hidden className="h-2" />
    ) : (
      <div key={line.key} data-area={line.area} className={cn("card-line text-xs", line.area === "top" && "min-h-5")}>
        {lineBoxes(layout, line.items, kept).map(({ kind, items, grow, shrink }) => {
          const [first] = items;
          const flex = { flexGrow: grow, flexShrink: shrink };
          if (kind === "fill") return <span key={first} className="ms-[calc(var(--card-gap)*-1)] flex-1" />;
          if (kind === "chip") {
            return (
              <CardRun key={first} style={flex}>
                {items.map((item) => (
                  <span key={item}>{isSpace(item) ? <span className="w-4" /> : parts[item]}</span>
                ))}
              </CardRun>
            );
          }
          if (isSpace(first!)) return null;
          return (
            <div key={first} className={kind === "text" ? TEXT[first!] : "flex items-center"} style={flex}>
              {kind === "text" && !isLocked(first!) && first !== "prs" ? <div>{parts[first!]}</div> : parts[first!]}
            </div>
          );
        })}
      </div>
    );
  return (
    <div className="flex flex-col gap-1 px-2.5 py-2">
      {lines.filter((line) => line.area === "top").map(draw)}
      <p className="line-clamp-2 min-h-[2lh] text-sm font-medium text-foreground/90 [overflow-wrap:anywhere]">
        {title}
      </p>
      {note}
      {lines.filter((line) => line.area !== "top").map(draw)}
    </div>
  );
}

import type { FocusEvent, ReactNode } from "react";
import { cn } from "~/lib/utils";
import { type CardItem, type CardLayout, type CardPart, isSpace, lineBoxes, shownLines } from "./cardLayout.logic";

/** Each part drawn, or nothing (null, false, "") when the card has no use for it now. */
export type CardPartNodes = Partial<Record<CardPart, ReactNode>>;

const shownBy = (parts: CardPartNodes) => (part: CardPart) => {
  const node = parts[part];
  return node !== undefined && node !== null && node !== false && node !== "";
};

/** How narrow a text gets before the chips beside it start to go: never less than what of it keeps its width. */
const NARROWEST: Partial<Record<CardItem, string>> = {
  project: "min-w-10",
  machine: "min-w-10",
  progress: "min-w-min",
  // Its chips wrap, so several PRs keep their actions.
  prs: "min-w-min",
};

/** Keyboard focus scrolls a run to a chip that was left off it; the ones that fit come back after. */
const scrollBack = (event: FocusEvent<HTMLElement>) => {
  event.currentTarget.scrollTop = 0;
};

/** A card's title and the lines around it, each part where the layout has it. */
export function CardLines({ layout, title, parts }: { layout: CardLayout; title: string; parts: CardPartNodes }) {
  const lines = shownLines(layout, shownBy(parts));
  const draw = (line: (typeof lines)[number]) =>
    line.blank ? (
      <div key={line.key} aria-hidden className="h-2" />
    ) : (
      <div key={line.key} data-area={line.area} className={cn("card-line text-xs", line.area === "top" && "min-h-5")}>
        {lineBoxes(layout, line.items).map(({ kind, items, shrink }) => {
          const [first] = items;
          if (kind === "fill") return <span key={first} className="ms-[calc(var(--card-gap)*-1)] flex-1" />;
          if (kind === "chip") {
            return (
              <div key={first} className="card-run" style={{ flexShrink: shrink ?? 0 }} onBlur={scrollBack}>
                {items.map((item) => (
                  <span key={item}>{isSpace(item) ? <span className="w-4" /> : parts[item]}</span>
                ))}
              </div>
            );
          }
          return (
            <div
              key={first}
              className={cn("flex items-center", shrink === null ? "shrink-0" : (NARROWEST[first!] ?? "min-w-0"))}
              style={shrink === null ? undefined : { flexShrink: shrink }}
            >
              {isSpace(first!) ? null : parts[first!]}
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
      {lines.filter((line) => line.area !== "top").map(draw)}
    </div>
  );
}

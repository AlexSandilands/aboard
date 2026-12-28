// Where a dragged part of the example card would land, from where the card's lines are and where the pointer is.
import {
  type CardArea,
  type CardItem,
  type CardLayout,
  type CardTarget,
  hasSpot,
  lineInUse,
  placeOf,
} from "~/components/board/cardLayout.logic";

/** Where a part would land: on the card, off it, or null for nowhere, when it goes back. */
export type Spot = CardTarget | "off" | null;

export type Box = Pick<DOMRect, "left" | "top" | "right" | "bottom">;

export const inBox = (box: Box, x: number, y: number, room = 0): boolean =>
  x >= box.left - room && x <= box.right + room && y >= box.top - room && y <= box.bottom + room;

/** How far the gap between two lines reaches into them, so it is easy to hit. */
export const GAP_REACH = 4;

/**
 * A line, or the gap between two under the title, from the card's top edge. Taken as a drag begins, and numbered as the
 * lines are without the dragged part. Nothing that opens up during the drag moves them.
 */
export type Place = { top: number; bottom: number } & ({ area: CardArea; line: number } | { newLine: number });

/** The places a dragged part can go, from the lines and gaps as they are drawn with it still in the layout. */
export function placesWithout(drawn: readonly Place[], layout: CardLayout, item: CardItem): Place[] {
  // The line the part is alone on goes with it, and the ones under it move up.
  const own = layout.middle.findIndex((items) => items.length === 1 && items[0] === item);
  const without = (n: number) => (own >= 0 && n > own ? n - 1 : n);
  return drawn
    .filter(({ top, bottom }) => bottom > top)
    .map((place): Place => {
      const { top, bottom } = place;
      if ("newLine" in place) {
        return { top: top - GAP_REACH, bottom: bottom + GAP_REACH, newLine: without(place.newLine) };
      }
      const { area, line } = place;
      if (area === "middle" && line === own) return { top, bottom, newLine: own };
      return {
        top: top + GAP_REACH,
        bottom: bottom - GAP_REACH,
        area,
        line: area === "middle" ? without(line) : line,
      };
    });
}

/** The place at `y`, or the nearest one. */
export function nearestPlace(places: readonly Place[], y: number): Place | undefined {
  const away = (place: Place) => Math.max(place.top - y, y - place.bottom, 0);
  return places.reduce<Place | undefined>((best, p) => (!best || away(p) < away(best) ? p : best), undefined);
}

/** The item a part dropped at the pointer goes before: the first whose middle is past it, on the pointer's own row. */
export function itemAfter(items: ReadonlyArray<{ id: CardItem; box: Box }>, x: number, y: number): CardItem | null {
  const next = items.find(
    ({ box }) => y < box.top - 2 || (y <= box.bottom + 3 && x < box.left + (box.right - box.left) / 2),
  );
  return next?.id ?? null;
}

export const sameSpot = (a: Spot, b: Spot): boolean => JSON.stringify(a) === JSON.stringify(b);

export const onCard = (spot: Spot | undefined): spot is CardTarget => !!spot && spot !== "off";

/** Where an item is, for a screen reader. */
export function placeWords(layout: CardLayout, item: CardItem): string {
  const place = placeOf(layout, item);
  if (!place) return "";
  const seen = place.items.filter((i) => hasSpot(layout, i));
  const line =
    place.area === "top"
      ? "the line above the title"
      : place.area === "bottom"
        ? "the last line"
        : `line ${layout.middle.slice(0, place.line + 1).filter((items) => lineInUse(layout, items)).length} under the title`;
  return `${seen.indexOf(item) + 1} of ${seen.length} on ${line}`;
}

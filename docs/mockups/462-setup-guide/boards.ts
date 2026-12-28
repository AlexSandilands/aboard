// The boards in the made-up backup, and which lanes the open board has.
import type { Mock } from "./state";

export interface Lane {
  name: string;
  /** Tasks in each column. */
  counts: [number, number, number, number, number];
  cards: Array<{ column: number; number: number; title: string }>;
}

/** The board a new install starts with. */
export const STARTER = "Main";

export const OLD_BOARDS: Array<{ name: string; color: number; tasks: number; lanes: Lane[] }> = [
  {
    name: "Shop",
    color: 210,
    tasks: 84,
    lanes: [
      { name: "General", counts: [1, 0, 0, 0, 14], cards: [{ column: 0, number: 81, title: "Renew the domain" }] },
      {
        name: "storefront",
        counts: [3, 2, 1, 1, 62],
        cards: [
          { column: 0, number: 84, title: "Gift cards at checkout" },
          { column: 1, number: 79, title: "Remember the last delivery address" },
          { column: 2, number: 77, title: "Faster product search" },
          { column: 3, number: 74, title: "Send refunds by email" },
        ],
      },
    ],
  },
  {
    name: "Side projects",
    color: 150,
    tasks: 19,
    lanes: [
      { name: "General", counts: [0, 0, 0, 0, 3], cards: [] },
      {
        name: "trail-map",
        counts: [4, 1, 0, 0, 11],
        cards: [
          { column: 0, number: 19, title: "Show huts on the map" },
          { column: 1, number: 16, title: "Work without a connection" },
        ],
      },
    ],
  },
];

const empty = (name: string): Lane => ({ name, counts: [0, 0, 0, 0, 0], cards: [] });

/** What the project step finds on this computer. */
export const FOLDERS = [
  { name: "storefront", repository: "github.com/acme/storefront" },
  { name: "billing-api", repository: "github.com/acme/billing-api" },
  { name: "trail-map", repository: "github.com/acme/trail-map" },
  { name: "recipes", repository: null },
];

export const repositoryOf = (project: string) => FOLDERS.find(({ name }) => name === project)?.repository ?? null;

/** Boards in the backup that aren't here, so they can still come back. */
export const goneBoards = ({ facts, boards }: Pick<Mock, "facts" | "boards">) =>
  facts.oldBoards ? OLD_BOARDS.filter(({ name }) => !boards.includes(name)) : [];

/** The board that came back with a project on it. While the first board is still here, projects go on that one. */
export const boardOf = (project: string, { boards, starter }: Pick<Mock, "boards" | "starter">) =>
  starter ? undefined : OLD_BOARDS.find(({ name, lanes }) => boards.includes(name) && lanes.some((lane) => lane.name === project))?.name;

export function lanesOf(mock: Mock): Lane[] {
  const { openBoard, projects, starter, boards } = mock;
  const lanes = OLD_BOARDS.find(({ name }) => name === openBoard)?.lanes ?? [empty("General")];
  // A project the guide adds goes on the board that is open while it runs.
  const own = openBoard === (starter ? STARTER : boards[0]);
  const added = own ? projects.filter((project) => !boardOf(project, mock)) : [];
  return [...lanes, ...added.map(empty)];
}

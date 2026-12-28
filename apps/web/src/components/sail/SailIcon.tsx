import { createLucideIcon, type IconNode } from "lucide-react";

const HULL: IconNode[number] = [
  "path",
  {
    d: "M19.79 4.21C18.7 3.13 17.27 3.6 16.05 4.55L11.64 8.29 8.92 8.29L6.89 10.32L6.89 13.04L10.96 17.11L13.68 17.11L15.71 15.08L15.71 12.36 19.45 7.95C20.4 6.73 20.87 5.3 19.79 4.21Z",
    key: "hull",
  },
];
const WINGS: IconNode[number] = ["path", { d: "M7.91 9.31L5.19 6.59M14.69 16.09L17.41 18.81", key: "wings" }];
const ENGINES: IconNode[number] = ["path", { d: "M7.57 4.21L2.81 8.97M19.79 16.43L15.03 21.19", key: "engines" }];

/**
 * Sail's icon wherever it stands for Sail itself: the lane pill, the epic button, the card menu, the task's side nav,
 * Settings and Stats (a robot means an agent). A spaceship from above flying to the top right, with a long neck, an
 * engine on each side and a lit tail. Lucide has only a rocket, which the update pill uses. Drawn on Lucide's grid so
 * it sits beside its icons.
 */
export const SailIcon = createLucideIcon("spaceship", [
  HULL,
  ["path", { d: "M5.87 14.74L2.81 19.15L4.85 21.19L9.26 18.13Z", fill: "currentColor", key: "tail" }],
  WINGS,
  ENGINES,
]);

/** The spaceship with its engines off, on a task card: Sail doesn't merge the task by itself. */
export const SailUnlitIcon = createLucideIcon("spaceship-unlit", [HULL, WINGS, ENGINES]);

/** The same with the booster fire lit: it merges by itself. The fire takes `--sail-fire`, else the icon's own colour. */
export const SailLitIcon = createLucideIcon("spaceship-lit", [
  HULL,
  [
    "path",
    {
      d: "M5.87 14.4C3.6 16.2 3.9 18.6 1.9 22.1C5.4 20.1 7.8 20.4 9.6 18.13Z",
      fill: "var(--sail-fire, currentColor)",
      stroke: "var(--sail-fire, currentColor)",
      strokeWidth: 1.5,
      key: "fire",
    },
  ],
  WINGS,
  ENGINES,
]);

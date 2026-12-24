// The sidebar's icon for each settings page, and the two drawn for it on Lucide's grid, like SailIcon.
import {
  BookOpenIcon,
  BotIcon,
  createLucideIcon,
  DatabaseBackupIcon,
  FolderIcon,
  GaugeIcon,
  KeyboardIcon,
  KeyRoundIcon,
  LayersIcon,
  ListTodoIcon,
  type LucideIcon,
  PaletteIcon,
  SendIcon,
  SettingsIcon,
  SquareKanbanIcon,
} from "lucide-react";
import { SailIcon } from "~/components/sail/SailIcon";
import type { SettingsPageId } from "./settingsNav.logic";

/** A filled dot, which Lucide's outline icons have no shape for. */
const dot = (cx: string, cy: string, r: string, key: string): ["circle", Record<string, string>] => [
  "circle",
  { cx, cy, r, fill: "currentColor", stroke: "none", key },
];

/** Cortex: a ball with its heart lit, and an orbit passing behind it. */
const CortexIcon = createLucideIcon("cortex", [
  ["circle", { cx: "12", cy: "12", r: "6.8", key: "ball" }],
  [
    "path",
    {
      d: "M17.39 6.23A11.2 3.6 -27 0 1 19.84 11.03M6.61 17.77A11.2 3.6 -27 0 1 4.16 12.97",
      strokeWidth: "1.5",
      key: "orbit",
    },
  ],
  dot("12", "12", "2", "heart"),
]);

/** Source control & issues: a branch that ends in an open issue. */
const SourceIcon = createLucideIcon("branch-issue", [
  ["path", { d: "M6 3v12", key: "trunk" }],
  ["circle", { cx: "6", cy: "18", r: "3", key: "commit" }],
  ["circle", { cx: "17", cy: "7", r: "4", key: "issue" }],
  dot("17", "7", "1.3", "open"),
  ["path", { d: "M17 11a7 7 0 0 1-7 7H9", key: "branch" }],
]);

export const SETTINGS_PAGE_ICONS: Record<SettingsPageId, LucideIcon> = {
  general: SettingsIcon,
  appearance: PaletteIcon,
  keybindings: KeyboardIcon,
  projects: FolderIcon,
  tasks: ListTodoIcon,
  "source-control": SourceIcon,
  providers: BotIcon,
  models: LayersIcon,
  skills: BookOpenIcon,
  handoffs: SendIcon,
  automations: SailIcon,
  "agent-controls": GaugeIcon,
  cortex: CortexIcon,
  devices: KeyRoundIcon,
  boards: SquareKanbanIcon,
  backups: DatabaseBackupIcon,
};

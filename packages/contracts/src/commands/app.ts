import { z } from "zod";
import { command } from "./define.ts";
import { boardRefField } from "./fields.ts";

// The commands for the desktop app on the same computer. All but `app open` are asked of the app itself, over a socket
// only its user can open (appControl.ts, ADR 0062).

const onOff = z.enum(["on", "off"]);
const cardPart = z.string().trim().min(1).max(40);
const fontField = z.string().trim().min(1).max(200);

const THIS_APP_ONLY =
  "It changes this computer's desktop app and nothing else: every browser and phone keeps a look of its own, which only it can change.";

export const APP_COMMANDS = [
  command({
    name: "app open",
    group: "app",
    summary: "Open the desktop app on this computer",
    keywords: ["start", "desktop", "window"],
    runs: "cli",
  }),
  command({
    name: "app status",
    group: "app",
    summary: "Show whether the app runs, its version, the board on screen and its switches",
    keywords: ["desktop", "running", "version"],
    runs: "cli",
  }),
  command({
    name: "app show",
    group: "app",
    summary: "Show a board in the app's window",
    details:
      "The app has to be signed in. While something in its window isn't saved, such as a plan somebody is writing, it stays as it is and the command says so. The window takes no typing until the other board is there.",
    keywords: ["desktop", "switch", "window"],
    input: { board: boardRefField },
    positionals: ["board"],
    changes: true,
    runs: "cli",
  }),
  command({
    name: "app theme",
    group: "app",
    summary: "Choose the app's theme, or whether it is light or dark",
    details: `Without anything it lists the themes. ${THIS_APP_ONLY} A theme you name is used for light and dark; to have a different one for each, pick them in Settings, under Appearance.`,
    keywords: ["desktop", "appearance", "colour", "color", "dark", "light"],
    examples: [
      { run: "app theme", does: "List the themes, and see which is on" },
      { run: "app theme tide --system", does: "Use Tide, light or dark as the system is" },
    ],
    input: {
      name: z.string().trim().min(1).max(200).optional().describe("The theme, by name or id."),
      light: z.boolean().optional().describe("Always light."),
      dark: z.boolean().optional().describe("Always dark."),
      system: z.boolean().optional().describe("Light or dark as the system is."),
    },
    positionals: ["name"],
    changes: true,
    runs: "cli",
  }),
  command({
    name: "app look",
    group: "app",
    summary: "Change the app's contrast, glass, motion, fonts and what a task card shows",
    details: `Without a flag it lists each setting, what it is now and what it takes. ${THIS_APP_ONLY}`,
    keywords: ["desktop", "appearance", "font", "animation", "card", "opacity"],
    examples: [
      { run: "app look", does: "See every setting and the parts of a card" },
      { run: 'app look --font "Inter" --font-size 15', does: "Change the interface's font" },
      { run: "app look --card-hide labels", does: "Take the labels off the task cards" },
    ],
    input: {
      contrast: z.number().optional().describe("The contrast of text and borders, in percent."),
      glass: z.number().optional().describe("How solid menus and dialogs are, in percent."),
      animations: z.number().optional().describe("How long panels take to slide, in milliseconds. 0 turns it off."),
      smoothMotion: onOff.optional().describe("Move the board's cards as snapshots while a panel slides."),
      zoom: onOff.optional().describe("Grow windows out of what opened them."),
      font: fontField.optional().describe('The interface\'s font, by name. "default" puts the standard one back.'),
      monoFont: fontField
        .optional()
        .describe('The font of code and ids, by name. "default" puts the standard one back.'),
      fontSize: z.number().optional().describe("The interface's size, in pixels."),
      cardShow: z.array(cardPart).max(40).optional().describe("A part to put back on the task card."),
      cardHide: z.array(cardPart).max(40).optional().describe("A part to take off the task card."),
    },
    flags: {
      contrast: { value: "percent" },
      glass: { value: "percent" },
      animations: { value: "ms" },
      smoothMotion: { value: "on|off" },
      zoom: { value: "on|off" },
      font: { value: "name" },
      monoFont: { value: "name" },
      fontSize: { value: "px" },
      cardShow: { value: "part" },
      cardHide: { value: "part" },
    },
    changes: true,
    runs: "cli",
  }),
  command({
    name: "app tray",
    group: "app",
    summary: "Choose the app's icon in the tray, or see which it is",
    keywords: ["desktop", "icon", "panel"],
    input: {
      icon: z
        .enum(["colour", "white", "black"])
        .optional()
        .describe("The icon. White and black are for a panel with icons of one colour. A Mac colours it by itself."),
    },
    positionals: ["icon"],
    changes: true,
    runs: "cli",
  }),
  command({
    name: "app release-notes",
    group: "app",
    summary: "Choose whether the app shows release notes after an update",
    keywords: ["desktop", "changelog", "what's new"],
    input: { show: onOff.optional().describe("Whether it shows them. Says which it is unless set.") },
    positionals: ["show"],
    changes: true,
    runs: "cli",
  }),
  command({
    name: "app insiders",
    group: "app",
    summary: "Choose whether the app takes pre-releases",
    details:
      "A pre-release runs on your real board, and a new version's changes to its data can't be undone. Turning this off keeps you on a pre-release until a normal release passes it.",
    keywords: ["desktop", "pre-release", "rc", "beta"],
    input: { get: onOff.optional().describe("Whether it takes them. Says which it is unless set.") },
    positionals: ["get"],
    changes: true,
    runs: "cli",
  }),
  command({
    name: "app update",
    group: "app",
    summary: "Look for a new version of the app, and have it ask you to install one that is ready",
    details:
      "The app asks in a window of its own before it installs anything, as it restarts. `cortex update` is for the server.",
    keywords: ["desktop", "upgrade", "version"],
    input: { auto: onOff.optional().describe("Whether the app looks for new versions by itself.") },
    flags: { auto: { value: "on|off" } },
    changes: true,
    runs: "cli",
  }),
] as const;

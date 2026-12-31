import { z } from "zod";
import { command } from "./define.ts";

// The board's settings, by the names `AppSettings` has them. Who may change which is settingRights.ts.

const settingField = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .describe("The setting, as `settings list` names it. A dot goes into one: `notifications.switches.news`.");

export const SETTINGS_COMMANDS = [
  command({
    name: "settings list",
    group: "settings",
    summary: "List every setting of the board, with its value and who may change it",
    keywords: ["config", "options", "preferences", "configuration"],
    board: "one",
  }),
  command({
    name: "settings get",
    group: "settings",
    summary: "Show one setting in full",
    keywords: ["config", "read"],
    examples: [
      { run: "settings get review-skill", does: "The skill reviewers follow" },
      { run: "settings get notifications", does: "All that is in one, by the names `settings set` takes" },
    ],
    input: { setting: settingField },
    positionals: ["setting"],
    flags: { setting: { value: "setting" } },
    board: "one",
  }),
  command({
    name: "settings set",
    group: "settings",
    summary: "Change a setting",
    details:
      "It says what the setting was and what it is now. Some wait for your yes on the board whoever changes them, because they run a program, let agents start by themselves or can't be taken back: `settings list` says which.",
    keywords: ["config", "change", "enable", "disable", "switch"],
    examples: [
      { run: "settings set auto-review on", does: "Switch one on" },
      { run: "settings set review-max-rounds 5", does: "Set a number" },
      { run: "settings set notifications.switches.news off", does: "Change one thing in a setting" },
      { run: "settings set ticket-systems --file tickets.json", does: "Take a list from a file" },
    ],
    input: {
      setting: settingField,
      value: z
        .string()
        .max(200_000)
        .describe("`on` or `off`, a number, a word, or JSON for a list. `none` for nothing."),
    },
    positionals: ["setting", "value"],
    flags: { setting: { value: "setting" }, value: { value: "value", file: "file" } },
    right: "agentAsks",
    spokenYes: true,
    changes: true,
    board: "one",
  }),
] as const;

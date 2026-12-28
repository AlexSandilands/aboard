// What the setup guide's Sail step picks and says. A set only ever switches on: turning things off is for Automations.
import { AUTOMATION_SET_IDS, AUTOMATION_SETS, type AutomationSetId } from "@repo/contracts";
import type { ListedAutomation } from "~/components/sail/AutomationsSplit";
import { pickedKeys } from "~/components/sail/turnOn.logic";

/** What the step reads of an automation. */
export type Item = {
  automation: Pick<ListedAutomation["automation"], "key" | "title" | "description" | "alwaysOn" | "blocked">;
  entry: Pick<ListedAutomation["entry"], "mode">;
};

const keysOf = (id: AutomationSetId) => new Set(AUTOMATION_SETS[id].items.map((i) => i.automation));
const isOn = (item: Item) => item.entry.mode === "on" || item.entry.mode === "preview";

/** What is on or in Preview of the other sets' and not of this one's, so choosing it doesn't look like it stops them. */
export function alsoOn(id: AutomationSetId, items: readonly Item[]): Item[] {
  const own = keysOf(id);
  const others = new Set(AUTOMATION_SET_IDS.flatMap((each) => [...keysOf(each)]));
  return items.filter((i) => isOn(i) && others.has(i.automation.key) && !own.has(i.automation.key));
}

/** The set ticked at first: Assist for someone who has all of it on and nothing more, else Hands-off. */
export function firstSet(items: readonly Item[]): AutomationSetId {
  return pickedKeys("assist", items).length === 0 && alsoOn("assist", items).length === 0 ? "assist" : "hands_off";
}

/** Whether any automation of a set is on already, which makes the button Save rather than Turn on Sail. */
export const anyOn = (items: readonly Item[]): boolean =>
  items.some((i) => isOn(i) && AUTOMATION_SET_IDS.some((id) => keysOf(id).has(i.automation.key)));

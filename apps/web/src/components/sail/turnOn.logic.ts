// What the window that switches several automations on lists, ticks and writes.
import {
  AUTOMATION_SET_IDS,
  AUTOMATION_SETS,
  boardState,
  SAIL_IMPROVE,
  whereEverywhere,
  type AutomationSetId,
  type SailOnMode,
  type WhereInput,
  type WhereWrite,
} from "@repo/contracts";
import type { ListedAutomation } from "./AutomationsSplit";

type Item = {
  automation: Pick<ListedAutomation["automation"], "key" | "description" | "alwaysOn" | "blocked">;
  entry: Pick<ListedAutomation["entry"], "mode">;
};

/** What a click ticks: everything that can go on, or a set. */
export type TurnOnPick = "all" | AutomationSetId;

export const TURN_ON_PICKS: ReadonlyArray<{ value: TurnOnPick; label: string }> = [
  { value: "all", label: "Everything" },
  ...[...AUTOMATION_SET_IDS].reverse().map((value) => ({ value, label: AUTOMATION_SETS[value].label })),
];

/** The ones not live for all projects, those in Preview included. Recurring tasks has no switch of its own. */
export const notLive = <T extends Item>(items: readonly T[]): T[] =>
  items.filter((i) => !i.automation.alwaysOn && i.entry.mode !== "on");

/** The keys a pick ticks: only what can be switched on now. */
export function pickedKeys(pick: TurnOnPick, items: readonly Item[]): string[] {
  const can = notLive(items)
    .filter((i) => !i.automation.blocked)
    .map((i) => i.automation.key);
  if (pick === "all") return can;
  const set = new Set(AUTOMATION_SETS[pick].items.map((i) => i.automation));
  return can.filter((key) => set.has(key));
}

/** "3 on" and how many are in Preview, for all projects. */
export function onCounts(items: readonly Item[]): { on: number; preview: number } {
  const own = items.filter((i) => !i.automation.alwaysOn);
  return {
    on: own.filter((i) => i.entry.mode === "on").length,
    preview: own.filter((i) => i.entry.mode === "preview").length,
  };
}

const DETAILS = new Map<string, string>([
  ...AUTOMATION_SET_IDS.flatMap((id) => AUTOMATION_SETS[id].items.map((i) => [i.automation, i.detail] as const)),
  [
    SAIL_IMPROVE,
    "Each week, looks back over the automations you asked it to improve and suggests better, tidier prompts.",
  ],
]);

/** One line on what it does: a set's own words, or the first sentence of its description. */
export const turnOnDetail = ({ automation }: Item): string =>
  DETAILS.get(automation.key) ?? automation.description.split(/(?<=\.)\s/)[0] ?? "";

/**
 * The writes that switch one automation on, or into Preview, for all projects. From off it is Everywhere, so the rows
 * Only in… left are dropped, except that going into Preview leaves what is live on its own as it is: a project, with
 * the epics in it, or an epic. One already in Preview only changes mode: Everywhere is for one that is off. A project switched off stays off.
 */
export function turnOnWrites(input: WhereInput, mode: SailOnMode): WhereWrite[] {
  if (boardState(input.board) !== "off") {
    return input.board === mode ? [] : [{ target: { kind: "board" }, mode }];
  }
  const liveProjects = new Set(input.projects.filter((p) => p.mode === "on").map((p) => p.id));
  // An epic in Preview in a live project would follow it to On without its own row.
  const kept = new Set([
    ...liveProjects,
    ...input.epics.filter((e) => e.mode === "on" || liveProjects.has(e.projectId)).map((e) => e.id),
  ]);
  return whereEverywhere(input, mode).filter(
    ({ target }) => mode === "on" || target.kind === "board" || !kept.has(target.id),
  );
}

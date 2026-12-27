// The mockup's made-up computer and what has been set up on it. Nothing here is real, and a reload starts over.
import { create } from "zustand";

export type Path = "me" | "sail";
export type StepId = "agents" | "github" | "project" | "sail" | "backup";
export type AgentId = "claude-code" | "codex" | "antigravity";
export type PageId =
  | "general"
  | "appearance"
  | "keybindings"
  | "projects"
  | "tasks"
  | "source-control"
  | "providers"
  | "models"
  | "skills"
  | "handoffs"
  | "automations"
  | "agent-controls"
  | "cortex"
  | "boards"
  | "backups";

/** What the bar can change about the computer. */
export interface Facts {
  agents: boolean;
  t3: boolean;
  gh: boolean;
  /** Whether the backup repository already has boards in it. */
  oldBoards: boolean;
}

export interface Mock {
  version: "window" | "board";
  names: 0 | 1 | 2;
  facts: Facts;
  path: Path | null;
  marks: Partial<Record<StepId, "done" | "skipped">>;
  /** Steps the user said not to be reminded of. */
  quiet: Partial<Record<StepId, true>>;
  /** Version 1's window. `only`: opened from Settings for one step, and goes back there. */
  guide: { at: "choose" | StepId | "end"; only?: boolean } | null;
  /** Version 2's list on the board: which item is open, and whether the list is there. */
  item: "choose" | StepId | "end";
  list: boolean;
  settings: PageId | null;
  picked: Record<AgentId, boolean>;
  t3Connected: boolean;
  project: string | null;
  set: "hands_off" | "assist";
  atOnce: number;
  repository: string;
  broughtBack: number;
}

const FIRST: Mock = {
  version: "window",
  names: 0,
  facts: { agents: true, t3: true, gh: false, oldBoards: false },
  path: null,
  marks: {},
  quiet: {},
  guide: { at: "choose" },
  item: "choose",
  list: false,
  settings: null,
  picked: { "claude-code": true, codex: true, antigravity: false },
  t3Connected: false,
  project: null,
  set: "hands_off",
  atOnce: 5,
  repository: "",
  broughtBack: 0,
};

export const useMock = create<Mock>(() => FIRST);
const { getState: get, setState: set } = useMock;

/** The steps a path has here, in order. GitHub drops out where `gh` was signed in before the guide got there. */
export function stepsOf({ path, facts, marks }: Pick<Mock, "path" | "facts" | "marks">): StepId[] {
  if (path !== "sail") return ["agents", "backup"];
  return ["agents", ...(facts.gh && !marks.github ? [] : (["github"] as const)), "project", "sail", "backup"];
}

/** What Settings marks: the chosen path's steps that aren't done, less the ones the user silenced. */
export const missing = (m: Mock): StepId[] => stepsOf(m).filter((id) => m.marks[id] !== "done" && !m.quiet[id]);

export const PAGE_OF: Record<StepId, PageId> = {
  agents: "providers",
  github: "source-control",
  project: "projects",
  sail: "automations",
  backup: "backups",
};

/** Starts over, keeping what the bar chose. */
export function restart(over: Partial<Mock> = {}) {
  const { version, names, facts } = { ...get(), ...over };
  const onBoard = version === "board";
  set({ ...FIRST, guide: onBoard ? null : FIRST.guide, list: onBoard, ...over, version, names, facts });
}

export function choose(path: Path) {
  const m = get();
  const next = stepsOf({ ...m, path }).find((id) => m.marks[id] !== "done") ?? "end";
  set({ path, item: next, ...(m.guide ? { guide: { at: next } } : {}) });
}

/** On from a step, done or skipped: the next one that isn't done, or the end. */
export function goOn(id: StepId, mark: "done" | "skipped") {
  const m = get();
  const marks = { ...m.marks, [id]: m.marks[id] === "done" ? "done" : mark } as Mock["marks"];
  const steps = stepsOf({ ...m, marks });
  const next = steps.slice(steps.indexOf(id) + 1).find((step) => marks[step] !== "done") ?? "end";
  const guide = !m.guide || m.guide.only ? null : ({ at: next } as const);
  // From Settings, one step was all that was asked for.
  set({ marks, guide, item: next });
}

/** Marks a step done and stays on it, to show what came of it. */
export const settle = (id: StepId, over: Partial<Mock> = {}) => set({ marks: { ...get().marks, [id]: "done" }, ...over });

export function goBack(id: StepId) {
  const m = get();
  const steps = stepsOf(m);
  const before = steps[steps.indexOf(id) - 1] ?? "choose";
  set({ item: before, ...(m.guide ? { guide: { at: before } } : {}) });
}

/** Opens one step, from a mark in Settings or the end's list. */
export function openStep(id: StepId | "choose", from: "settings" | "guide" = "guide") {
  if (get().version === "board") set({ settings: null, list: true, item: id });
  else set({ guide: { at: id, only: from === "settings" && id !== "choose" } });
}

/** The guide again, from Settings: at what is left, or at the first question when nothing is. */
export function openGuide() {
  const m = get();
  const at = m.path === null ? "choose" : (stepsOf(m).find((id) => m.marks[id] !== "done") ?? "choose");
  if (m.version === "board") set({ settings: null, list: true, item: at });
  else set({ guide: { at } });
}

export const setMock = set;
export const NAMES = [
  {
    question: "Who starts your agents?",
    me: "I do",
    sail: "Sail does",
    meIs: "You start your agents",
    sailIs: "Sail starts your agents",
  },
  {
    question: "What do you want the board to do?",
    me: "Keep track",
    sail: "Get work done",
    meIs: "Keep track",
    sailIs: "Get work done",
  },
  {
    question: "How do you want to start?",
    me: "Keep a log",
    sail: "Set sail",
    meIs: "Keep a log",
    sailIs: "Set sail",
  },
] as const;

// The mockup's made-up computer and what has been set up on it. Nothing here is real, and a reload starts over.
import { create } from "zustand";

export type Path = "me" | "sail";
export type StepId = "agents" | "github" | "project" | "sail" | "backup";
export type Place = "choose" | StepId | "end";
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
  /** The window: version 1's guide, and in both versions the one step Settings opens. */
  guide: { at: Place } | null;
  /** Where a step opened on its own goes back to, the last one first to return to. */
  back: Array<"settings" | Place>;
  /** Version 2's list on the board: which item is open, and whether the list is there. */
  item: Place;
  list: boolean;
  settings: PageId | null;
  /** Agents ticked, and those that are connected: a tick writes nothing by itself. */
  picked: Record<AgentId, boolean>;
  connected: Record<AgentId, boolean>;
  t3Connected: boolean;
  /** Projects added in the guide or on the Projects page. */
  projects: string[];
  set: "hands_off" | "assist";
  /** The automations that are on. */
  autos: string[];
  /** Bringing boards back pauses Sail, as in the app. */
  paused: boolean;
  atOnce: number;
  repository: string;
  /** Boards brought back, the open one, and whether the empty board of a new install is still there. */
  boards: string[];
  openBoard: string;
  starter: boolean;
}

const FIRST: Mock = {
  version: "window",
  names: 0,
  facts: { agents: true, t3: true, gh: false, oldBoards: false },
  path: null,
  marks: {},
  quiet: {},
  guide: { at: "choose" },
  back: [],
  item: "choose",
  list: false,
  settings: null,
  picked: { "claude-code": true, codex: true, antigravity: false },
  connected: { "claude-code": false, codex: false, antigravity: false },
  t3Connected: false,
  projects: [],
  set: "hands_off",
  autos: [],
  paused: false,
  atOnce: 5,
  repository: "",
  boards: [],
  openBoard: "Main",
  starter: true,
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
  set({ path, back: [], ...show(m, next) });
}

/** Shows a screen where the guide is now: in the window, or in the list. */
const show = (m: Mock, place: Place): Partial<Mock> => (m.guide ? { guide: { at: place } } : { item: place });

/** Back to where the step was opened from; null when it is part of the guide's own row of steps. */
function comeBack(m: Mock): Partial<Mock> | null {
  const from = m.back.at(-1);
  if (from === undefined) return null;
  return { back: m.back.slice(0, -1), ...(from === "settings" ? { guide: null } : show(m, from)) };
}

/** On from a step, done or skipped: back where it was opened, else the next one that isn't done, or the end. */
export function goOn(id: StepId, mark: "done" | "skipped") {
  const m = get();
  // A step opened on its own wasn't asked for, so leaving it skips nothing.
  const marks = mark === "skipped" && (m.back.length > 0 || m.marks[id] === "done") ? m.marks : { ...m.marks, [id]: mark };
  const steps = stepsOf({ ...m, marks });
  const next = steps.slice(steps.indexOf(id) + 1).find((step) => marks[step] !== "done") ?? "end";
  set({ marks, ...(comeBack(m) ?? show(m, next)) });
}

/** Marks a step done and stays on it, to show what came of it. */
export const settle = (id: StepId, over: Partial<Mock> = {}) => set({ marks: { ...get().marks, [id]: "done" }, ...over });

export function goBack(id: StepId) {
  const m = get();
  const steps = stepsOf(m);
  set(comeBack(m) ?? show(m, steps[steps.indexOf(id) - 1] ?? "choose"));
}

/** Opens one step on its own, which goes back to where it was opened. */
export function openStep(id: StepId, from: "settings" | Place) {
  const m = get();
  if (from === "settings") set({ guide: { at: id }, back: ["settings"] });
  else set({ back: [...m.back, from], ...show(m, id) });
}

/** The guide again, from Settings: at what is left, or at the first question. */
export function openGuide(at?: Place) {
  const m = get();
  const place = at ?? (m.path === null ? "choose" : (stepsOf(m).find((id) => m.marks[id] !== "done") ?? "choose"));
  if (m.version === "board") set({ settings: null, list: true, item: place, back: [] });
  else set({ guide: { at: place }, back: [] });
}

/** Connects the ticked agents, or takes one out again: its address and skills go. */
export function connectPicked() {
  const m = get();
  set({ connected: { ...m.picked }, marks: { ...m.marks, agents: "done" } });
}
export function disconnect(id: AgentId) {
  const m = get();
  const connected = { ...m.connected, [id]: false };
  const { agents: _agents, ...rest } = m.marks;
  set({ connected, picked: connected, marks: Object.values(connected).some(Boolean) ? m.marks : rest });
}

/** What is on, however it was switched; with nothing on, Sail isn't set up. */
export function setAutos(autos: string[]) {
  const { sail: _sail, ...rest } = get().marks;
  set({ autos, marks: autos.length > 0 ? { ...rest, sail: "done" } : rest });
}

/** Whether the first board is untouched, so boards that come back replace it, its settings and its automations. */
export const makesWay = ({ starter, projects }: Mock) => starter && projects.length === 0;

/** As the app does it. The made-up boards had Sail on, with `autos`, so it is always paused once they are here. */
export function bringBack(boards: string[], autos: string[]) {
  const m = get();
  const replaced: Partial<Mock> = makesWay(m)
    ? { starter: false, openBoard: boards[0] ?? m.openBoard, autos, set: "hands_off", marks: { ...m.marks, sail: "done" } }
    : {};
  set({ boards: [...m.boards, ...boards], paused: true, ...replaced });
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

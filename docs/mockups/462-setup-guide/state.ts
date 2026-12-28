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
}

export interface Mock {
  facts: Facts;
  path: Path | null;
  marks: Partial<Record<StepId, "done" | "skipped">>;
  /** Steps the user said not to be reminded of. */
  quiet: Partial<Record<StepId, true>>;
  /** The guide's window, or the one step Settings opens in it. */
  guide: { at: Place } | null;
  /** Where a step opened on its own goes back to, the last one first to return to. */
  back: Array<"settings" | Place>;
  settings: PageId | null;
  /** What Get it was pressed for, and the agents that then turned up. */
  getting: Array<AgentId | "t3-code">;
  got: AgentId[];
  /** Agents ticked, and those that are connected: a tick writes nothing by itself. */
  picked: Record<AgentId, boolean>;
  connected: Record<AgentId, boolean>;
  t3Connected: boolean;
  /** Projects added in the guide or on the Projects page. */
  projects: string[];
  set: "hands_off" | "assist";
  /** The automations that are on. */
  autos: string[];
  atOnce: number;
  repository: string;
  /** Whether the board's own Set up button was sent away. */
  dismissed: boolean;
}

const FIRST: Mock = {
  facts: { agents: true, t3: true, gh: false },
  path: null,
  marks: {},
  quiet: {},
  guide: { at: "choose" },
  back: [],
  settings: null,
  getting: [],
  got: [],
  picked: { "claude-code": true, codex: true, antigravity: false },
  connected: { "claude-code": false, codex: false, antigravity: false },
  t3Connected: false,
  projects: [],
  set: "hands_off",
  autos: [],
  atOnce: 5,
  repository: "",
  dismissed: false,
};

export const useMock = create<Mock>(() => FIRST);
const { getState: get, setState: set } = useMock;

/** The steps a path has here, in order. GitHub drops out where `gh` was signed in before the guide got there. */
export function stepsOf({ path, facts, marks }: Pick<Mock, "path" | "facts" | "marks">): StepId[] {
  const github = facts.gh && !marks.github ? [] : (["github"] as const);
  return ["agents", ...github, "project", ...(path === "sail" ? (["sail"] as const) : [])];
}

/** What Settings marks: the chosen path's steps that aren't done, less the ones the user silenced. The board works
 * without a backup, so the guide has no step for it and only the mark reminds of it. */
export const missing = (m: Mock): StepId[] => [...stepsOf(m), "backup" as const].filter((id) => m.marks[id] !== "done" && !m.quiet[id]);

/** The board suggests the guide while two or more of its steps are left: one thing missing is what the dots are for. */
export const suggestsSetup = (m: Mock) => !m.dismissed && missing(m).filter((id) => id !== "backup").length >= 2;

export const PAGE_OF: Record<StepId, PageId> = {
  agents: "providers",
  github: "source-control",
  project: "projects",
  sail: "automations",
  backup: "backups",
};

/** Starts over, keeping what the bar chose. */
export function restart(over: Partial<Mock> = {}) {
  set({ ...FIRST, facts: get().facts, ...over });
}

export function choose(path: Path) {
  const m = get();
  const next = stepsOf({ ...m, path }).find((id) => m.marks[id] !== "done") ?? "end";
  set({ path, back: [], guide: { at: next } });
}

/** Back to where the step was opened from; null when it is part of the guide's own row of steps. */
function comeBack(m: Mock): Partial<Mock> | null {
  const from = m.back.at(-1);
  if (from === undefined) return null;
  return { back: m.back.slice(0, -1), guide: from === "settings" ? null : { at: from } };
}

/** On from a step, done or skipped: back where it was opened, else the next one that isn't done, or the end. */
export function goOn(id: StepId, mark: "done" | "skipped") {
  const m = get();
  // A step opened on its own wasn't asked for, so leaving it skips nothing.
  const marks = mark === "skipped" && (m.back.length > 0 || m.marks[id] === "done") ? m.marks : { ...m.marks, [id]: mark };
  const steps = stepsOf({ ...m, marks });
  const next = steps.slice(steps.indexOf(id) + 1).find((step) => marks[step] !== "done") ?? "end";
  set({ marks, ...(comeBack(m) ?? { guide: { at: next } }) });
}

/** Marks a step done and stays on it, to show what came of it. */
export const settle = (id: StepId, over: Partial<Mock> = {}) => set({ marks: { ...get().marks, [id]: "done" }, ...over });

export function goBack(id: StepId) {
  const m = get();
  const steps = stepsOf(m);
  set(comeBack(m) ?? { guide: { at: steps[steps.indexOf(id) - 1] ?? "choose" } });
}

/** Opens one step on its own, which goes back to where it was opened. */
export function openStep(id: StepId, from: "settings" | Place) {
  set({ guide: { at: id }, back: from === "settings" ? ["settings"] : [...get().back, from] });
}

/** The guide again, from Settings: at what is left, or at the first question. */
export function openGuide(at?: Place) {
  const m = get();
  const place = at ?? (m.path === null ? "choose" : (stepsOf(m).find((id) => m.marks[id] !== "done") ?? "choose"));
  set({ guide: { at: place }, back: [] });
}

/** The agents on this computer. */
export const foundAgents = ({ facts, got }: Pick<Mock, "facts" | "got">): AgentId[] => [
  ...(facts.agents ? (["claude-code", "codex"] as const) : []),
  ...got,
];

/** Finds what Get it was pressed for, as if it had been installed; with nothing pressed, the usual two. */
export function lookAgain() {
  const m = get();
  const agents = m.getting.filter((id) => id !== "t3-code");
  const t3 = m.facts.t3 || m.getting.includes("t3-code");
  set({
    facts: { ...m.facts, t3, agents: m.facts.agents || m.getting.length === 0 },
    getting: [],
    got: [...m.got, ...agents],
    picked: { ...m.picked, ...Object.fromEntries(agents.map((id) => [id, true])) },
  });
}

/** Connects the ticked agents, or takes one out again: its address and skills go. */
export function connectPicked() {
  const m = get();
  const now = foundAgents(m).filter((id) => m.picked[id]);
  set({
    connected: { ...m.connected, ...Object.fromEntries(now.map((id) => [id, true])) },
    marks: { ...m.marks, agents: "done" },
  });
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

export const setMock = set;
/** The path, as Settings names it. */
export const PATH_NAMES: Record<Path, string> = { me: "You start your agents", sail: "Sail starts your agents" };

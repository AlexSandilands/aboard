import {
  boardState,
  parseLogins,
  projectState,
  stateOf,
  modeToBe,
  type SailAutomation,
  type SailConfig,
  type SailMode,
  type SailScopeEntry,
  type WhereInput,
  type WhereProject,
  type WhereState,
} from "@repo/contracts";
import type { WhereScopeWrite } from "~/state/scopeWrites";
import type { HeaderLoss } from "./where.logic";

// Review PRs in the project table: two sources (task PRs and other people's), who counts as other people, and Approve,
// per project. The engine only looks at projects where the automation is on, so a project runs if either source is on
// and each source's switch writes the mode together with its own key. The board's keys are the All projects row, and
// a project stores a key only where it differs from the board (docs/features/sail.md#other-peoples-prs).

export type ReviewSource = "ownPrs" | "otherPrs";
const SOURCES: readonly ReviewSource[] = ["ownPrs", "otherPrs"];

/** The modes, and the config set at each scope. `board` includes the automation's defaults; `projects` is only what each sets. */
export interface ReviewPrsScopes {
  input: WhereInput;
  board: SailConfig;
  projects: Readonly<Record<string, SailConfig>>;
}

/** The same from the scopes' entries, `null` being the board's; null while one isn't loaded. */
export function reviewPrsScopes(
  automation: Pick<SailAutomation, "key" | "defaults">,
  input: WhereInput,
  entriesAt: (projectId: string | null) => readonly SailScopeEntry[] | undefined,
): ReviewPrsScopes | null {
  const configAt = (id: string | null) => {
    const entries = entriesAt(id);
    return entries && (entries.find((e) => e.automation === automation.key)?.config ?? {});
  };
  const board = configAt(null);
  const projects: Record<string, SailConfig> = {};
  for (const { id } of input.projects) {
    const config = configAt(id);
    if (!config) return null;
    projects[id] = config;
  }
  return board ? { input, board: { ...automation.defaults, ...board }, projects } : null;
}

/** What one edit does at one scope. A config key set to undefined is removed, so the scope follows the board again. */
export type ReviewPrsWrite = WhereScopeWrite;

type Sources = Record<ReviewSource, boolean>;

const isOn = (state: WhereState): boolean => state !== "off";

/** A source as the board's keys set it, whether or not the board itself runs. */
const boardSource = ({ board }: ReviewPrsScopes, source: ReviewSource): boolean =>
  source === "ownPrs" ? board.ownPrs !== false : board.otherPrs === true;

/** The boolean a project stores for `key`, or null where it follows the board. */
function ownFlag(scopes: ReviewPrsScopes, id: string, key: string): boolean | null {
  const value = scopes.projects[id]?.[key];
  return typeof value === "boolean" ? value : null;
}

const stateIn = (scopes: ReviewPrsScopes, id: string): WhereState => {
  const project = scopes.input.projects.find((p) => p.id === id);
  return project ? projectState(scopes.input.board, project) : "off";
};

/** Whether a source runs in this project: the automation is on there and the source isn't switched off. */
export function sourceOn(scopes: ReviewPrsScopes, id: string, source: ReviewSource): boolean {
  return isOn(stateIn(scopes, id)) && (ownFlag(scopes, id, source) ?? boardSource(scopes, source));
}

/** Whether a source runs for projects that follow the board: what the All projects row means for new ones. */
export const boardSourceOn = (scopes: ReviewPrsScopes, source: ReviewSource): boolean =>
  isOn(boardState(scopes.input.board)) && boardSource(scopes, source);

const rowSources = (scopes: ReviewPrsScopes, id: string): Sources => ({
  ownPrs: sourceOn(scopes, id, "ownPrs"),
  otherPrs: sourceOn(scopes, id, "otherPrs"),
});

/** The board's state and source keys after an edit, which a project's writes are measured against. */
interface BoardAfter {
  state: WhereState;
  sources: Sources;
}

/** The writes that put one project on `target`, given the board it will sit under. */
function projectWrites(
  scopes: ReviewPrsScopes,
  after: BoardAfter,
  project: WhereProject,
  target: Sources,
): ReviewPrsWrite[] {
  const runs = target.ownPrs || target.otherPrs;
  const state = stateOf(project.mode, after.state);
  let mode: SailMode | undefined;
  if (isOn(state) !== runs) {
    // A project that keeps running when the board stops under it keeps what it was doing: Preview stays Preview.
    const before = stateIn(scopes, project.id);
    mode = runs && isOn(before) ? before : modeToBe(isOn(after.state), runs);
  }
  // Its own On or Preview now only repeats the board.
  else if (runs && project.mode === after.state) mode = "inherit";

  const own = scopes.projects[project.id] ?? {};
  const config: Record<string, unknown> = {};
  for (const source of SOURCES) {
    // A project that is off holds nothing: its next switch writes both sources.
    const want = !runs || target[source] === after.sources[source] ? undefined : target[source];
    if (own[source] !== want) config[source] = want;
  }
  const hasConfig = Object.keys(config).length > 0;
  if (mode === undefined && !hasConfig) return [];
  return [
    {
      target: { kind: "project", id: project.id },
      ...(mode === undefined ? {} : { mode }),
      ...(hasConfig ? { config } : {}),
    },
  ];
}

/** One project's source switched: its mode (on if either source is) and both sources' keys. */
export function sourceRowWrites(
  scopes: ReviewPrsScopes,
  id: string,
  source: ReviewSource,
  on: boolean,
): ReviewPrsWrite[] {
  const project = scopes.input.projects.find((p) => p.id === id);
  if (!project) return [];
  const after: BoardAfter = {
    state: boardState(scopes.input.board),
    sources: { ownPrs: boardSource(scopes, "ownPrs"), otherPrs: boardSource(scopes, "otherPrs") },
  };
  return projectWrites(scopes, after, project, { ...rowSources(scopes, id), [source]: on });
}

/**
 * A source's header: the source on or off in every project, the other source staying as each row shows it. The board
 * goes first, so nothing is off on the way, then each project is put back on what it should show under the new board.
 * A project left with neither source also drops its epics' own On or Preview, as Off everywhere does.
 */
export function sourceHeaderWrites(scopes: ReviewPrsScopes, source: ReviewSource, on: boolean): ReviewPrsWrite[] {
  const { input } = scopes;
  const current = boardState(input.board);
  const target: Sources = {
    ownPrs: boardSourceOn(scopes, "ownPrs"),
    otherPrs: boardSourceOn(scopes, "otherPrs"),
    [source]: on,
  };
  const runs = target.ownPrs || target.otherPrs;
  const after: BoardAfter = {
    state: !runs ? "off" : current !== "off" ? current : "on",
    // With nothing running the keys go back to their defaults: a later Mode On, which writes only the mode, then
    // reviews task PRs as a first-time board does, not nothing at all.
    sources: runs ? target : { ownPrs: true, otherPrs: false },
  };
  const boardMode: SailMode | undefined = runs === isOn(current) ? undefined : runs ? "on" : "inherit";
  const config = {
    // Stored only where they differ from the automation's defaults, so an old board's row stays as it was.
    ownPrs: after.sources.ownPrs ? undefined : false,
    otherPrs: after.sources.otherPrs ? true : undefined,
  };
  const writes: ReviewPrsWrite[] = [
    { target: { kind: "board" }, ...(boardMode === undefined ? {} : { mode: boardMode }), config },
  ];
  for (const project of input.projects) {
    const next = { ...rowSources(scopes, project.id), [source]: on };
    writes.push(...projectWrites(scopes, after, project, next));
    // An epic's own On only reaches its tasks' PRs, so Your PRs off everywhere takes it too.
    if (!(source === "ownPrs" && !on) && (next.ownPrs || next.otherPrs)) continue;
    for (const epic of input.epics) {
      if (epic.projectId === project.id && (epic.mode === "on" || epic.mode === "preview")) {
        writes.push({ target: { kind: "epic", id: epic.id, projectId: project.id }, mode: "inherit" });
      }
    }
  }
  return writes;
}

/**
 * What a source's header click takes away, or null when it takes nothing a person set. Switching off drops a source a
 * project has on although the board doesn't give it (and epics' own On or Preview it would leave behind); turning on
 * drops the projects that keep it off on purpose: switched off themselves, or with the source off.
 */
export function sourceHeaderLoss(
  scopes: ReviewPrsScopes,
  shown: readonly string[],
  source: ReviewSource,
  turnOn: boolean,
): HeaderLoss | null {
  const titles = (ids: Set<string>) => scopes.input.projects.filter((p) => ids.has(p.id)).map((p) => p.title);
  if (turnOn) {
    const excluded = new Set(
      scopes.input.projects
        .filter((p) => shown.includes(p.id) && (p.mode === "off" || ownFlag(scopes, p.id, source) === false))
        .map((p) => p.id),
    );
    return excluded.size > 0 ? { projects: titles(excluded), epics: 0 } : null;
  }
  const own = new Set(shown.filter((id) => sourceOn(scopes, id, source) && !boardSourceOn(scopes, source)));
  const epics = scopes.input.epics.filter(
    (e) =>
      (e.mode === "on" || e.mode === "preview") && (source === "ownPrs" || !sourceOn(scopes, e.projectId, "ownPrs")),
  );
  return own.size + epics.length > 0 ? { projects: titles(own), epics: epics.length } : null;
}

/** Whether Approve is on for this project, read where Others' is on (it has no effect elsewhere). */
export function approveOn(scopes: ReviewPrsScopes, id: string): boolean {
  return ownFlag(scopes, id, "otherApprove") ?? scopes.board.otherApprove === true;
}

/** One project's Approve, stored only where it differs from the board. */
export const approveRowWrite = (id: string, on: boolean): ReviewPrsWrite => ({
  target: { kind: "project", id },
  config: (_own, board) => ({ otherApprove: on === (board.otherApprove === true) ? undefined : on }),
});

/** Approve's header: the board's value, every project following it again. */
export function approveHeaderWrites(scopes: ReviewPrsScopes, on: boolean): ReviewPrsWrite[] {
  return [
    { target: { kind: "board" }, config: { otherApprove: on ? true : undefined } },
    ...scopes.input.projects
      // A row showing no Approve keeps its own: it comes back when Others' does.
      .filter((p) => ownFlag(scopes, p.id, "otherApprove") !== null && sourceOn(scopes, p.id, "otherPrs"))
      .map((p): ReviewPrsWrite => ({ target: { kind: "project", id: p.id }, config: { otherApprove: undefined } })),
  ];
}

/** The projects Approve's header click would override, among those that show it. */
export function approveHeaderLoss(
  scopes: ReviewPrsScopes,
  shown: readonly string[],
  turnOn: boolean,
): HeaderLoss | null {
  const projects = scopes.input.projects
    .filter((p) => shown.includes(p.id) && sourceOn(scopes, p.id, "otherPrs"))
    .filter((p) => ownFlag(scopes, p.id, "otherApprove") === !turnOn)
    .map((p) => p.title);
  return projects.length > 0 ? { projects, epics: 0 } : null;
}

export const boardPeople = (scopes: ReviewPrsScopes): string[] => parseLogins(scopes.board.otherAuthors);

/** Whether the project has its own list. */
export const hasOwnPeople = (scopes: ReviewPrsScopes, id: string): boolean =>
  typeof scopes.projects[id]?.otherAuthors === "string";

/** Who is reviewed in this project: its own list, or the board's. */
export function peopleIn(scopes: ReviewPrsScopes, id: string): string[] {
  return hasOwnPeople(scopes, id) ? parseLogins(scopes.projects[id]!.otherAuthors) : boardPeople(scopes);
}

const sameLogins = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && [...a].sort().join() === [...b].sort().join();

/** People to put on a list, or one to take off. An edit rather than the list, which can have others' edits in it. */
export type PeopleEdit = { add: readonly string[] } | { remove: string };

const withPeople = (people: readonly string[], edit: PeopleEdit): string[] =>
  "remove" in edit ? people.filter((p) => p !== edit.remove) : [...new Set([...people, ...edit.add])];

/** An edit of a project's list: it replaces the board's, and matching the board's again drops it. */
export const peopleRowWrite = (id: string, edit: PeopleEdit): ReviewPrsWrite => ({
  target: { kind: "project", id },
  config: (own, board) => {
    const everywhere = parseLogins(board.otherAuthors);
    const people = withPeople(typeof own.otherAuthors === "string" ? parseLogins(own.otherAuthors) : everywhere, edit);
    return { otherAuthors: sameLogins(people, everywhere) ? undefined : people.join(", ") };
  },
});

/** Puts a project back on the board's list. */
export const peopleResetWrite = (id: string): ReviewPrsWrite => ({
  target: { kind: "project", id },
  config: { otherAuthors: undefined },
});

/** An edit of the board's list, which every project without its own follows. */
export const peopleBoardWrite = (edit: PeopleEdit): ReviewPrsWrite => ({
  target: { kind: "board" },
  config: (own, defaults) => ({
    otherAuthors: withPeople(parseLogins(own.otherAuthors ?? defaults.otherAuthors), edit).join(", "),
  }),
});

/** The names to offer: already used on the board, in this table or as the authors waiting for your approval. */
export function peopleRoster(scopes: ReviewPrsScopes, waiting: ReadonlyArray<string | null>): string[] {
  const lists = scopes.input.projects.map((p) => (hasOwnPeople(scopes, p.id) ? peopleIn(scopes, p.id) : []));
  const authors = waiting.flatMap((author) => (author ? [author.toLowerCase()] : []));
  return [...new Set([...boardPeople(scopes), ...lists.flat(), ...authors])];
}

/** Whether a row differs from All projects: counted for "N differ", and a dot on the row. */
export function reviewRowDiffers(scopes: ReviewPrsScopes, id: string): boolean {
  const state = stateIn(scopes, id);
  const board = boardState(scopes.input.board);
  if (isOn(state) && isOn(board) && state !== board) return true;
  if (SOURCES.some((source) => sourceOn(scopes, id, source) !== boardSourceOn(scopes, source))) return true;
  if (!sourceOn(scopes, id, "otherPrs")) return false;
  return approveOn(scopes, id) !== (scopes.board.otherApprove === true) || hasOwnPeople(scopes, id);
}

/** What projects added later get. */
export function reviewNewProjects(scopes: ReviewPrsScopes): string {
  const board = boardState(scopes.input.board);
  const word = (source: ReviewSource) =>
    boardSourceOn(scopes, source) ? (board === "preview" ? "in Preview" : "on") : "off";
  return `New projects: your PRs ${word("ownPrs")}, others' ${word("otherPrs")}.`;
}

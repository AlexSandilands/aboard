import { isDeepStrictEqual } from "node:util";
import { boardState, projectState, type SailConfig, type SailMode } from "@repo/contracts";
import { expect, it } from "vitest";
import {
  approveHeaderWrites,
  approveOn,
  approveRowWrite,
  sourceHeaderLoss,
  sourceHeaderWrites,
  sourceOn,
  sourceRowWrites,
  type ReviewPrsScopes,
  type ReviewPrsWrite,
  type ReviewSource,
} from "./reviewPrs.logic";

const SOURCES = ["ownPrs", "otherPrs"] as const;
const DEFAULTS: SailConfig = { ownPrs: true, otherPrs: false, otherAuthors: "", otherApprove: false };

/** What is stored: the board's config without the defaults, as the server has it. */
interface Stored {
  modes: Record<string, SailMode>;
  configs: Record<string, SailConfig>;
}

const scopesOf = ({ modes, configs }: Stored): ReviewPrsScopes => ({
  input: {
    board: modes.board!,
    projects: ["a", "b"].map((id) => ({ id, title: id, mode: modes[id]! })),
    epics: [{ id: "e", number: 5, projectId: "a", mode: modes.e! }],
  },
  board: { ...DEFAULTS, ...configs.board },
  projects: { a: configs.a!, b: configs.b! },
});

/** What is stored once the writes are saved: a mode replaces the one there, and an undefined key goes. */
function saved(stored: Stored, writes: ReviewPrsWrite[]): Stored {
  const next: Stored = { modes: { ...stored.modes }, configs: { ...stored.configs } };
  for (const { target, mode, config } of writes) {
    const at = target.kind === "board" ? "board" : target.id;
    if (mode) next.modes[at] = mode;
    if (!config) continue;
    const own = next.configs[at] ?? {};
    const above = at === "board" ? DEFAULTS : { ...DEFAULTS, ...next.configs.board };
    const keys = typeof config === "function" ? config(own, above) : config;
    next.configs[at] = Object.fromEntries(Object.entries({ ...own, ...keys }).filter(([, v]) => v !== undefined));
  }
  return next;
}

/** Whether Sail reviews there and how: what each source and Approve come to, and On or Preview. */
function effective(stored: Stored, id: string) {
  const scopes = scopesOf(stored);
  const ownPrs = sourceOn(scopes, id, "ownPrs");
  const otherPrs = sourceOn(scopes, id, "otherPrs");
  const project = scopes.input.projects.find((p) => p.id === id)!;
  return {
    ownPrs,
    otherPrs,
    // Neither source on is as good as off, whatever the mode says.
    state: ownPrs || otherPrs ? projectState(scopes.input.board, project) : "off",
  };
}

type Effective = ReturnType<typeof effective>;

/** What a project added later gets. */
function freshProject({ modes, configs }: Stored): Record<ReviewSource, boolean> {
  const config = { ...DEFAULTS, ...configs.board };
  const runs = boardState(modes.board!) !== "off";
  return { ownPrs: runs && config.ownPrs === true, otherPrs: runs && config.otherPrs === true };
}

/** Whether a project stores a mode or a source that the board gives it anyway. */
function repeatsBoard({ modes, configs }: Stored, id: string): boolean {
  const board: SailConfig = { ...DEFAULTS, ...configs.board };
  return (
    (modes[id] !== "inherit" && modes[id] === modes.board) ||
    SOURCES.some((source) => source in configs[id]! && configs[id]![source] === board[source])
  );
}

const MODES: SailMode[] = ["inherit", "on", "preview", "off"];
const BOARD_CONFIGS: SailConfig[] = [{}, { otherPrs: true }, { ownPrs: false, otherPrs: true }];
const PROJECT_CONFIGS: SailConfig[] = [undefined, true, false].flatMap((ownPrs) =>
  [undefined, true, false].map((otherPrs) => ({
    ...(ownPrs === undefined ? {} : { ownPrs }),
    ...(otherPrs === undefined ? {} : { otherPrs }),
  })),
);

/** Every board, with every project "a" and its epic under it, beside a "b" that runs on its own settings. */
const EVERY_BOARD: Stored[] = MODES.filter((mode) => mode !== "off").flatMap((board) =>
  BOARD_CONFIGS.flatMap((boardConfig) =>
    MODES.flatMap((a) =>
      PROJECT_CONFIGS.flatMap((config) =>
        (["inherit", "on"] as const).map((e) => ({
          modes: { board, a, b: "preview" as const, e },
          configs: { board: boardConfig, a: config, b: { otherPrs: true } },
        })),
      ),
    ),
  ),
);

const CLICKS = SOURCES.flatMap((source) => [true, false].map((on) => ({ source, on })));

/** What a project comes to once `source` is switched: that alone, and Preview stays Preview while it keeps running. */
function switched(was: Effective, now: Effective, { source, on }: (typeof CLICKS)[number]): Effective {
  const next = { ...was, [source]: on };
  const runs = next.ownPrs || next.otherPrs;
  return { ...next, state: !runs ? "off" : was.state === "off" ? now.state : was.state };
}

/** The first few clicks that did something else than they should, as [the click, what it did, what it should do]. */
const mistakes = (click: (before: Stored, click: (typeof CLICKS)[number]) => { does: object; should: object }) =>
  EVERY_BOARD.flatMap((before) =>
    CLICKS.flatMap((at) => {
      const { does, should } = click(before, at);
      return isDeepStrictEqual(does, should) ? [] : [{ click: at, before, does, should }];
    }),
  ).slice(0, 3);

it("a project's switch turns that source on or off there, and nothing else anywhere", () => {
  const wrong = mistakes((before, click) => {
    const after = saved(before, sourceRowWrites(scopesOf(before), "a", click.source, click.on));
    const now = effective(after, "a");
    return {
      does: { a: now, b: effective(after, "b"), board: [after.modes.board, after.configs.board] },
      should: {
        a: switched(effective(before, "a"), now, click),
        b: effective(before, "b"),
        board: [before.modes.board, before.configs.board],
      },
    };
  });
  expect(wrong).toEqual([]);
});

it("a source's header turns it on or off in every project and for new ones, and leaves the other source", () => {
  const wrong = mistakes((before, click) => {
    const { source, on } = click;
    const after = saved(before, sourceHeaderWrites(scopesOf(before), source, on));
    const [a, b] = [effective(after, "a"), effective(after, "b")];
    return {
      does: { a, b, fresh: freshProject(after), repeatsTheBoard: ["a", "b"].filter((id) => repeatsBoard(after, id)) },
      should: {
        a: switched(effective(before, "a"), a, click),
        b: switched(effective(before, "b"), b, click),
        fresh: { ...freshProject(before), [source]: on },
        // One that does would miss the board's next change.
        repeatsTheBoard: [],
      },
    };
  });
  expect(wrong).toEqual([]);
});

it("a source's header takes an epic's own On only with Your PRs, and asks before that and before an opt-out goes", () => {
  const wrong = mistakes((before, { source, on }) => {
    const scopes = scopesOf(before);
    const after = saved(before, sourceHeaderWrites(scopes, source, on));
    const loss = sourceHeaderLoss(scopes, ["a", "b"], source, on);
    // An epic's own On only reaches its tasks' PRs.
    const goes = before.modes.e === "on" && ((source === "ownPrs" && !on) || effective(after, "a").state === "off");
    const optedOut = on && (before.modes.a === "off" || before.configs.a![source] === false);
    return {
      does: { epic: after.modes.e, asksForEpics: loss?.epics ?? 0, asksForA: loss?.projects.includes("a") ?? false },
      should: {
        epic: goes ? "inherit" : before.modes.e,
        asksForEpics: goes ? 1 : 0,
        asksForA: optedOut || (!on && effective(before, "a")[source] && !freshProject(before)[source]),
      },
    };
  });
  expect(wrong).toEqual([]);
});

it("Approve is switched in the one project, or wherever it shows, and follows the board where they agree", () => {
  const before: Stored = {
    modes: { board: "on", a: "inherit", b: "inherit", e: "inherit" },
    configs: { board: {}, a: { otherPrs: true, otherApprove: true }, b: { otherApprove: false } },
  };
  const approves = (stored: Stored) => ["a", "b"].map((id) => approveOn(scopesOf(stored), id));

  const off = saved(before, [approveRowWrite("a", false)]);
  expect(approves(off)).toEqual([false, false]);
  expect(off.configs.a).toEqual({ otherPrs: true });
  const again = saved(off, [approveRowWrite("a", true)]);
  expect(approves(again)).toEqual([true, false]);

  // b shows no Approve while Others' is off there, so its own no is still there when that comes on.
  const everywhere = saved(off, approveHeaderWrites(scopesOf(off), true));
  expect(approves(everywhere)).toEqual([true, false]);
  const nowhere = saved(again, approveHeaderWrites(scopesOf(again), false));
  expect(approves(nowhere)).toEqual([false, false]);
  expect(nowhere.configs).toEqual({ board: {}, a: { otherPrs: true }, b: { otherApprove: false } });
});

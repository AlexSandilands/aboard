import { z } from "zod";
import { BRAND, brandEnv } from "./brand.ts";
import { APP_COMMANDS } from "./commands/app.ts";
import { DesktopUpdateState } from "./desktop.ts";

// What the desktop app takes from the command line on the same computer (ADR 0062): one line of JSON in, one out, over a
// socket only its user can open. A request is one of the list's `app` commands, and nothing else.

/** Where the way in is. The app makes the folder, and the command line looks in it. */
export interface AppPlace {
  dir: string;
  /** Linux and macOS: the socket. */
  socket: string;
  /** Windows: the file that has the pipe's name, which is another at each start. */
  pipeFile: string;
}

export const appPlaceIn = (dir: string): AppPlace => ({ dir, socket: `${dir}/app.sock`, pipeFile: `${dir}/pipe` });

/** The installed app's folder. */
export const appHome = (home: string): string => `${home}/.${BRAND.id}-app`;

/** For the command line alone: the folder of another app than the installed one, such as a sandbox's. */
export const APP_HOME_ENV = brandEnv("APP_HOME");

/** The longest line the app takes, and the longest the command line does, in characters. */
export const APP_REQUEST_MAX = 64 * 1024;
export const APP_ANSWER_MAX = 4 * 1024 * 1024;

type AppCommand = (typeof APP_COMMANDS)[number];
type Inputs = { [C in AppCommand as C["name"]]: C["input"] };

/** Every app command but the one that starts it. */
export type AppRequestName = Exclude<keyof Inputs, "app open">;

const taken = <N extends AppRequestName>(name: N) =>
  z.strictObject({
    command: z.literal(name),
    args: z.strictObject(APP_COMMANDS.find((c) => c.name === name)!.input as Inputs[N]),
  });

const TAKEN = {
  "app status": taken("app status"),
  "app show": taken("app show"),
  "app theme": taken("app theme"),
  "app look": taken("app look"),
  "app tray": taken("app tray"),
  "app release-notes": taken("app release-notes"),
  "app insiders": taken("app insiders"),
  "app update": taken("app update"),
} satisfies Record<AppRequestName, z.ZodType>;
type Taken = (typeof TAKEN)[AppRequestName];

/** Everything the app takes. An unknown command or argument is refused, not dropped. */
export const AppRequest = z.discriminatedUnion("command", Object.values(TAKEN) as [Taken, ...Taken[]]);
export type AppRequest = z.infer<typeof AppRequest>;
export type AppRequestArgs<N extends AppRequestName> = Extract<AppRequest, { command: N }>["args"];

/** Which of `--light`, `--dark` and `--system` were given. Only one makes sense. */
export function themeModesOf(args: AppRequestArgs<"app theme">): Array<"light" | "dark" | "system"> {
  return (["light", "dark", "system"] as const).filter((mode) => args[mode]);
}

/** A text from the app or its page, which goes to a terminal: cut to fit, and nothing in it may move the cursor. */
const line = (max: number) => z.string().transform((text) => text.slice(0, max).replaceAll(/\p{Cc}/gu, " "));

const ThemeSide = z.enum(["light", "dark"]);
const NamedTheme = z.object({ id: line(200), name: line(200) });

export const AppTheme = z.object({
  mode: z.enum(["light", "dark", "system"]),
  /** What is on screen now. */
  shown: ThemeSide,
  /** The theme of each side. */
  light: NamedTheme,
  dark: NamedTheme,
  themes: z.array(NamedTheme.extend({ sides: z.array(ThemeSide), own: z.boolean() })).max(1000),
});
export type AppTheme = z.infer<typeof AppTheme>;

const LookValue = z.union([z.number(), z.boolean(), line(200)]);

export const AppLook = z.object({
  settings: z
    .array(
      z.object({
        /** The argument of `app look` that sets it. */
        key: line(40),
        name: line(100),
        value: LookValue,
        standard: LookValue,
        /** What it takes, in a few words. */
        takes: line(200),
      }),
    )
    .max(100),
  /** The parts of a task card. One that is always on can't be taken off. */
  card: z.array(z.object({ id: line(40), name: line(100), on: z.boolean(), always: z.boolean() })).max(100),
});
export type AppLook = z.infer<typeof AppLook>;

const ListedBoard = z.object({ id: line(100), name: line(200), shown: z.boolean() });

const Update = DesktopUpdateState.extend({
  currentVersion: line(50),
  version: line(50).nullable(),
  disabledReason: line(200).nullable(),
  error: line(1000).nullable(),
});

/** What each command answers with. */
export const APP_RESULTS = {
  "app status": z.object({
    version: line(50),
    /** The server it shows; null until one is chosen. */
    server: line(300).nullable(),
    boards: z.array(ListedBoard),
    /** Why a board isn't on screen, in a sentence; null while one is. */
    notShown: line(1000).nullable(),
    windowOpen: z.boolean(),
    trayIcon: line(20),
    releaseNotes: z.boolean(),
    update: Update,
  }),
  "app show": z.object({ board: ListedBoard }),
  "app theme": AppTheme,
  "app look": AppLook,
  "app tray": z.object({ icon: line(20), icons: z.array(line(20)) }),
  "app release-notes": z.object({ on: z.boolean() }),
  "app insiders": z.object({ on: z.boolean() }),
  "app update": z.object({
    update: Update,
    /** The app's window asks whether to install it now. */
    asks: z.boolean(),
  }),
} as const satisfies Record<AppRequestName, z.ZodType>;
export type AppResult<N extends AppRequestName> = z.infer<(typeof APP_RESULTS)[N]>;

export const AppAnswer = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), data: z.unknown() }),
  z.object({ ok: z.literal(false), code: line(40), error: line(1000) }),
]);
export type AppAnswer = z.infer<typeof AppAnswer>;

/** What the app passes on to its page: a look at the theme or the look, or a change of them. */
export type DesktopAppearanceAsk = Extract<AppRequest, { command: "app theme" | "app look" }>;
/**
 * Before `app show` puts another page in its place: whether the page holds something that isn't saved. One that doesn't takes no
 * input from then on, until it is gone or is told to `stay` after all.
 */
export const DesktopLeaveAsk = z.strictObject({ command: z.enum(["leave", "stay"]) });
export type DesktopLeaveAsk = z.infer<typeof DesktopLeaveAsk>;
export const DesktopLeave = z.object({ unsaved: z.boolean() });
export type DesktopLeave = z.infer<typeof DesktopLeave>;
/** The page's answer: how things are now, or why it changed nothing. */
export type DesktopAppearanceAnswer =
  | { ok: true; data: AppTheme | AppLook | DesktopLeave }
  | { ok: false; error: string };

/** The app to its page (through the preload), and back. An ask isn't carried out after `until` (ms since the epoch). */
export interface DesktopPageAsk {
  id: string;
  ask: DesktopAppearanceAsk | DesktopLeaveAsk;
  until: number;
}
export const DesktopPageAnswer = z.object({
  id: z.string().max(100),
  answer: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), data: z.unknown() }),
    z.object({ ok: z.literal(false), error: line(1000) }),
  ]),
});
export type DesktopPageAnswer = z.infer<typeof DesktopPageAnswer>;

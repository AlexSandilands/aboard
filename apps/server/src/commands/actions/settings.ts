import {
  type AppSettings,
  BOARD_SETTINGS,
  type CommandArgs,
  flagOf,
  SETTING_NAMES,
  settingChanges,
  settingRight,
  SETTINGS,
  type SettingName,
  UpdateSettingsInput,
} from "@repo/contracts";
import { AppError } from "../../errors.ts";
import type { Services } from "../../services/types.ts";
import { columns, lines, toType } from "../text.ts";
import { action, type CommandOn } from "../types.ts";
import { changes, inShort, shownValue, skillNamed, typedValue } from "../values.ts";

// The board's settings, listed from their schema (docs/features/cli.md#settings).

/** `reviewMaxRounds` as it is typed: review-max-rounds. */
export const typedSetting = (name: string): string => flagOf({ flags: {} }, name);
const plain = (name: string): string => name.toLowerCase().replaceAll(/[-_ ]/g, "");

const SKILLS: ReadonlySet<SettingName> = new Set<SettingName>(["reviewSkill", "planSkill"]);
/** Never shown or taken here, so that no token ends up in a terminal's history or the record. */
const TOKENS = new Set(["t3token"]);

interface Place {
  name: SettingName;
  /** What in it, for a dotted name. */
  path: string[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const at = (value: unknown, path: readonly string[]): unknown =>
  path.reduce<unknown>((in_, key) => (isRecord(in_) && Object.hasOwn(in_, key) ? in_[key] : undefined), value);

/** `value` with what is at `path` replaced, and the rest as it is. */
const put = (value: unknown, path: readonly string[], to: unknown): unknown => {
  const [key, ...rest] = path;
  if (key === undefined) return to;
  const record = isRecord(value) ? value : {};
  return { ...record, [key]: put(record[key], rest, to) };
};

/** The setting somebody typed, in camel or kebab case, and what in it. */
export function placeOf(services: Services, typed: string): Place {
  const [first = "", ...keys] = typed.split(".").map((part) => part.trim());
  const name = SETTING_NAMES.find((n) => plain(n) === plain(first));
  if (!name) {
    if (TOKENS.has(plain(first))) {
      throw new AppError("VALIDATION", "The T3 Code token is set on the board only: Settings → T3 Code");
    }
    const near = SETTING_NAMES.filter((n) => plain(n).includes(plain(first)));
    throw new AppError(
      "NOT_FOUND",
      `There is no setting ${first}. ${near.length > 0 ? `Did you mean ${near.map(typedSetting).join(" or ")}?` : "`settings list` has them"}`,
    );
  }
  // What is in it now has the names, as they are written there; one it could have is taken as typed.
  let inside: unknown = services.settings.get()[name];
  const path = keys.map((key) => {
    const known = isRecord(inside) ? (Object.keys(inside).find((k) => plain(k) === plain(key)) ?? key) : key;
    inside = isRecord(inside) ? inside[known] : undefined;
    return known;
  });
  return { name, path };
}

const typedPlace = ({ name, path }: Place): string => [typedSetting(name), ...path].join(".");

/**
 * How deep the board merges a change into a setting, by what is on the way there: what a change leaves out stays, and
 * what it says is stored as the owner's own.
 */
const MERGED: ReadonlySet<string> = new Set([
  "handoffMenus",
  "modelTiers",
  "notifications",
  "notifications.switches",
  "operationModels",
  "setupGuide",
  "setupGuide.quiet",
]);
const merges = ({ name, path }: Place): boolean => MERGED.has([name, ...path].join("."));

/** `value` for the setting at `on`, with only what leads to `path` where the rest needn't be said. */
const onlyAt = (value: unknown, on: Place, path: readonly string[]): unknown => {
  const [key, ...rest] = path;
  if (key === undefined || !merges(on) || !isRecord(value)) return value;
  return { [key]: onlyAt(value[key], { name: on.name, path: [...on.path, key] }, rest) };
};

/** The change that puts `value` there; null when the setting doesn't take it. */
function patchFor(settings: AppSettings, { name, path }: Place, value: unknown): UpdateSettingsInput | null {
  const parsed = UpdateSettingsInput.safeParse({
    [name]: onlyAt(put(settings[name], path, value), { name, path: [] }, path),
  });
  if (!parsed.success) return null;
  const taken = at(parsed.data[name as keyof UpdateSettingsInput], path);
  // A name the setting doesn't know is dropped by the schema rather than refused.
  return taken === undefined ? null : parsed.data;
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** Where `before` and `after` differ, as deep as both can be followed. */
function differing(before: unknown, after: unknown, path: readonly string[] = []): string[][] {
  if (same(before, after)) return [];
  const [a, b] = [before ?? {}, after ?? {}];
  if (!isRecord(a) || !isRecord(b)) return [[...path]];
  const inside = [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((key) =>
    differing(at(a, [key]), at(b, [key]), [...path, key]),
  );
  return inside.length > 0 ? inside : [[...path]];
}

/**
 * What a change does to its setting, from what is typed up to the first name that has all of it: a rule of the setting
 * can change what is beside the typed name too, such as a command that goes when its kind does. Null when the setting
 * doesn't take it.
 */
function effectOf(services: Services, place: Place, typed: unknown): (Effect & { patch: UpdateSettingsInput }) | null {
  const settings = services.settings.get();
  const patch = patchFor(settings, place, typed);
  if (!patch) return null;
  const before = settings[place.name];
  const after = services.settings.preview(patch)[place.name];
  const path = differing(before, after).reduce<string[]>((shared, changed) => {
    const parts = shared.findIndex((key, i) => key !== changed[i]);
    return parts < 0 ? shared : shared.slice(0, parts);
  }, place.path);
  return { patch, shown: { name: place.name, path }, was: at(before, path) ?? null, to: at(after, path) ?? null };
}

const whoMay = (name: SettingName): string =>
  !settingChanges(name) ? "read only" : settingRight(name) === "agentAsks" ? "an agent asks" : "always asks";

/** All a change does, as it is stored: `shown` is what has the whole of it, which can be more than the place typed. */
interface Effect {
  shown: Place;
  was: unknown;
  to: unknown;
}

/** `typed` is what was asked for at `place`. */
type Asked = CommandArgs<"settings set"> & Effect & { place: Place; typed: unknown };

function takes(on: CommandOn, place: Place): string {
  const { name, path } = place;
  const now = at(on.services.settings.get()[name], path);
  if (path.length > 0 && now === undefined) return `There is no ${typedPlace(place)}`;
  if (typeof now === "boolean") return `${typedPlace(place)} is on or off`;
  if (typeof now === "number") return `${typedPlace(place)} is a number: ${SETTINGS[name]?.about ?? ""}`;
  const result = UpdateSettingsInput.safeParse({ [name]: "" });
  const why = result.success ? "" : result.error.issues[0]?.message;
  return lines(
    `${typedPlace(place)} doesn't take that. ${SETTINGS[name]?.about ?? ""}`,
    why && `(${why})`,
    `${toType(on, `settings get ${typedPlace(place)} --json`)} shows how it is written`,
  );
}

export const settingsActions = [
  action("settings list", {
    run: (_args, { services }) => {
      const settings = services.settings.get();
      return SETTING_NAMES.map((name) => ({
        name: typedSetting(name),
        value: settings[name],
        about: SETTINGS[name]?.about ?? null,
        right: settingChanges(name) ? settingRight(name) : null,
      }));
    },
    text: (settings, on) =>
      lines(
        columns(
          settings.map((s, i) => [s.name, inShort(s.value, 40), whoMay(SETTING_NAMES[i]!), s.about ?? "Not described"]),
        ),
        `\n"An agent asks": yours at once, and an agent's waits for your yes. "Always asks": yours waits for a yes on the board too. ${toType(on, "settings get <setting>")} shows one in full.`,
      ),
  }),

  action("settings get", {
    run: ({ setting }, { services }) => {
      const place = placeOf(services, setting);
      const value = at(services.settings.get()[place.name], place.path);
      if (value === undefined) throw new AppError("NOT_FOUND", `There is no ${typedPlace(place)}`);
      return {
        name: typedPlace(place),
        value,
        about: SETTINGS[place.name]?.about ?? null,
        right: settingChanges(place.name) ? settingRight(place.name) : null,
      };
    },
    text: ({ name, value, about }) =>
      lines(
        isRecord(value) && shownValue(value).startsWith("{")
          ? columns(Object.entries(value).map(([key, inside]) => [`${name}.${key}`, inShort(inside, 200)]))
          : Array.isArray(value)
            ? `${name}: ${value.length === 0 ? "none" : `\n${JSON.stringify(value, null, 2)}`}`
            : `${name}: ${shownValue(value)}`,
        about && `${about}.`,
      ),
  }),

  action("settings set", {
    shared: ({ setting }) => ![...BOARD_SETTINGS].some((name) => plain(name) === plain(setting.split(".")[0]!)),
    prepare: (args, on): Asked => {
      const { services } = on;
      const place = placeOf(services, args.setting);
      if (!settingChanges(place.name)) {
        throw new AppError("VALIDATION", `${typedPlace(place)} can only be read`);
      }
      const isSkill = SKILLS.has(place.name);
      // Its parts are put into prompts as they are, so a skill is only ever one that is there, by its name.
      if (isSkill && place.path.length > 0) {
        const whole = typedSetting(place.name);
        throw new AppError("VALIDATION", `${whole} is changed as a whole: \`settings set ${whole} <skill>\``);
      }
      const settings = services.settings.get();
      const typed = isSkill
        ? skillNamed(on, args.value)
        : typedValue({ safeParse: (value) => ({ success: patchFor(settings, place, value) !== null }) }, args.value);
      const effect = typed === undefined ? null : effectOf(services, place, typed);
      if (!effect) throw new AppError("VALIDATION", takes(on, place));
      const { shown, was, to } = effect;
      if (same(was, to)) {
        throw new AppError(
          "CONFLICT",
          lines(
            `${typedPlace(place)} is ${inShort(to)} already`,
            merges(place) &&
              `What a change leaves out of it stays: set one thing in it, as ${typedPlace(place)}.<name>`,
          ),
        );
      }
      return { ...args, place, typed, shown, was, to };
    },
    right: ({ place }) => settingRight(place.name),
    ask: (args) => ({
      title: `Change the setting ${typedPlace(args.shown)}?`,
      body: `${SETTINGS[args.place.name]?.about ?? "Nothing is written down about this one"}.`,
      ...changes([{ label: typedPlace(args.shown), before: args.was, after: args.to }]),
      yes: "Change setting",
    }),
    run: (args, { services, ctx }) => {
      const { place, typed, shown, was, to } = args;
      // Worked out again from the settings as they are now: a yes to one thing in a setting leaves the rest of it alone,
      // and is for no other change than the one that was shown.
      const effect = effectOf(services, place, typed);
      if (!effect || !same([effect.shown, effect.was, effect.to], [shown, was, to])) {
        throw new AppError(
          "CONFLICT",
          `${typedPlace(shown)} was changed since this was asked. Look again, and ask again`,
        );
      }
      const now = services.settings.update(effect.patch);
      if (place.name === "checkForUpdates" && now.checkForUpdates) void ctx.server?.updates()?.refresh();
      return { name: typedPlace(shown), before: was, after: at(now[shown.name], shown.path) ?? null };
    },
    text: ({ name, before, after }) => `${name}: ${inShort(before, 2000)} → ${inShort(after, 2000)}`,
  }),
];

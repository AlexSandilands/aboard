import { BRAND } from "./brand.ts";

// The names Sail, Fleet and the Logbook had before ADR 0024: Autopilot, Machines and the activity log. They are read
// only where something written under them still exists: a machine's unapplied change log, a backup, the database that
// migration 069 converts, and the pull request posts, sessions and worktrees that outlive the rename. Nothing writes
// them.

/** The actor, the task field, the board filter and the attention reason all had this one value. */
const SAIL_WAS = "autopilot";

const renamedFrom =
  (names: Readonly<Record<string, string>>) =>
  (name: string): string =>
    Object.hasOwn(names, name) ? names[name]! : name;

/** An actor as stored before the rename, under its present name. Any other comes back as it is, as below. */
export const renamedActor = renamedFrom({ [SAIL_WAS]: "sail" });

/** A key of an object that names Sail: a task's field, a board filter, an attention reason. */
export const renamedSailKey = renamedFrom({ [SAIL_WAS]: "sail" });

/** A Logbook entry's type. */
export const renamedEntryType = renamedFrom({ autopilot_run: "sail_run" });

export const renamedNotificationKind = renamedFrom({
  autopilot_failed: "sail_failed",
  autopilot_notice: "sail_notice",
});

/** A key of the `settings` table. */
export const renamedSettingKey = renamedFrom({
  autopilotPaused: "sailPaused",
  autopilotEngine: "sailEngine",
  autopilotDismissedHints: "sailDismissedHints",
});

/** A setting of one automation: Fix PRs' switch for the reviews Sail posts. */
export const renamedConfigKey = renamedFrom({ onAutopilotReview: "onSailReview" });

/** A notification's dedupe key, or the start of one: `autopilot:<run>` and `autopilot-paused:<automation>:…`. */
export const renamedNotificationKey = (key: string): string => key.replace(/^autopilot(?=:|-paused:)/, "sail");

/** `object` with the keys `rename` knows under their present names, in the same order. */
export const renameKeys = (
  object: Readonly<Record<string, unknown>>,
  rename: (key: string) => string,
): Record<string, unknown> => Object.fromEntries(Object.entries(object).map(([key, value]) => [rename(key), value]));

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A Logbook entry's payload: an `updated` entry lists the fields it changed. */
export const renamedEntryPayload = (type: string, payload: unknown): unknown =>
  type === "updated" && isObject(payload) && Array.isArray(payload.fields)
    ? {
        ...payload,
        fields: payload.fields.map((field: unknown) => (typeof field === "string" ? renamedSailKey(field) : field)),
      }
    : payload;

const renamedActorOf = (value: unknown): unknown => (typeof value === "string" ? renamedActor(value) : value);

/** `value` with the actors under `keys` renamed, when it is an object that has them. */
const withActors = (value: unknown, keys: readonly string[]): unknown =>
  isObject(value)
    ? { ...value, ...Object.fromEntries(keys.filter((k) => k in value).map((k) => [k, renamedActorOf(value[k])])) }
    : value;

/** `value[key]` put through `change`, when `value` is an object that has it. */
const within = (value: unknown, key: string, change: (inner: unknown) => unknown): unknown =>
  isObject(value) && key in value ? { ...value, [key]: change(value[key]) } : value;

const each =
  (change: (item: unknown) => unknown) =>
  (value: unknown): unknown =>
    Array.isArray(value) ? value.map(change) : value;

/**
 * The payload of a change log entry of format 2, as format 3 has it: the renamed task field, actors, Logbook entries
 * and notification kinds. It reads a payload nothing has checked yet, so whatever it doesn't expect stays as it is.
 */
export function renamedChangeLogPayload(payload: unknown): unknown {
  const notice = (value: unknown): unknown => {
    if (!isObject(value)) return value;
    const out = { ...value };
    if (typeof out.kind === "string") out.kind = renamedNotificationKind(out.kind);
    for (const key of ["dedupeKey", "keyPrefix"]) {
      const was = out[key];
      if (typeof was === "string") out[key] = renamedNotificationKey(was);
    }
    return out;
  };
  const entry = (value: unknown): unknown =>
    isObject(value) && typeof value.type === "string"
      ? {
          ...value,
          actor: renamedActorOf(value.actor),
          type: renamedEntryType(value.type),
          payload: renamedEntryPayload(value.type, value.payload),
        }
      : value;
  const review = (value: unknown): unknown =>
    within(
      withActors(value, ["openedBy", "reviewer"]),
      "findings",
      each((f) => withActors(f, ["resolvedBy"])),
    );
  const task = (value: unknown): unknown =>
    isObject(value)
      ? within(renameKeys(value, renamedSailKey), "attentionRequest", (r) => withActors(r, ["actor"]))
      : value;

  let out = within(payload, "state", (state) => within(within(state, "task", task), "reviews", each(review)));
  out = within(out, "events", each(entry));
  out = within(out, "identity", (identity) => withActors(identity, ["createdBy"]));
  out = within(out, "notice", notice);
  return within(out, "resolve", notice);
}

// ── Backups ──────────────────────────────────────────────────────────────
// A dump holds its tables by name, with the columns of the schema it was taken at. Only the table names are put right
// on reading: the rows are loaded into that older schema, and migration 069 converts them.

/** The tables of a dump that were renamed: their name now, and the one a schema before migration 069 has. */
export const LEGACY_TABLES: Readonly<Record<string, string>> = {
  sail_settings: "autopilot_settings",
  sail_recurring: "autopilot_recurring",
  sail_custom: "autopilot_custom",
  logbook_entries: "task_events",
};

const renamedTable = renamedFrom(Object.fromEntries(Object.entries(LEGACY_TABLES).map(([now, was]) => [was, now])));

/** A dump as read from a file, its tables (and the manifest's counts of them) under their present names. */
export const renamedDump = (dump: unknown): unknown =>
  isObject(dump)
    ? within(renameKeys(dump, renamedTable), "manifest", (manifest) =>
        within(manifest, "counts", (counts) => (isObject(counts) ? renameKeys(counts, renamedTable) : counts)),
      )
    : dump;

/** The file of a folder dump that held Sail's switches (`sail.json`). */
export const LEGACY_SAIL_BACKUP_FILE = "autopilot.json";

// ── Pull requests ────────────────────────────────────────────────────────
// Posts stay on a pull request for as long as it is open, so what was posted before the rename still has to read as
// Sail's: its rounds count, its threads resolve, and a PR the user stopped stays stopped.

/** The mark Sail's posts started with (`prReviewMarker`). */
export const legacyPrReviewMarker = (): string => `📋 ${BRAND.name} Autopilot`;

/** The hidden marker on other people's pull requests (`REVIEW_MARKER`). */
export const LEGACY_REVIEW_MARKER = "<!-- autopilot-review";

// ── Sessions and worktrees ───────────────────────────────────────────────

/** The names of sessions Sail started (`sailSessionName`): "#7 Add a cart · Autopilot: Fix PRs", "Autopilot · Improve automations". */
export const isLegacySailSessionName = (name: string): boolean =>
  name === "Autopilot session" || name.startsWith("Autopilot · ") || /^#\d+ .* · Autopilot(: .+)?$/s.test(name);

/** What the branches of Sail's worktrees started with: ones from before the rename are still cleaned up. */
export const LEGACY_SAIL_BRANCH_PREFIX = "autopilot/";

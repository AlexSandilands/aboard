import type {
  SailConfig,
  SailMode,
  SailOverview,
  SailScopeEntry,
  UpdateSailSettingInput,
  WhereTarget,
} from "@repo/contracts";
import type { QueryClient, QueryKey } from "@tanstack/react-query";
import { api } from "~/lib/api";
import { type AtOnce, patchServerCopy, type ReadBefore, savedPart, serverCopyOf, type Shown } from "./optimistic";
import { queryKeys } from "./queryKeys";
import { type ScopeConfigEdit, type ScopeEdit, scopeKeyOf, shownScopeEdits } from "./shownChanges.logic";

/*
 * The writes to an automation's switch and config at a scope (useAtOnce, docs/features/live-sync.md): apart from the
 * hooks, so that they can be tested against a cache. The server replaces a scope's whole config, so each is an edit,
 * made to the config the server has when it is sent.
 */

type Write<Vars, Result> = Omit<AtOnce<Vars, Result>, "failed">;

const enc = encodeURIComponent;

const targetPath = (target: WhereTarget) =>
  target.kind === "board"
    ? "board"
    : target.kind === "project"
      ? `projects/${enc(target.id)}`
      : `projects/${enc(target.projectId)}/epics/${enc(target.id)}`;

/** Where an automation's switch and config at a scope are saved. */
export const scopeSettingPath = (target: WhereTarget, automation: string) =>
  `/api/sail/${targetPath(target)}/${enc(automation)}`;

/** An automation's changes reach the server in the order they were made, as each sends its whole config at a scope. */
const scopeOrder = (automation: string) => `sail-scope:${automation}`;

/**
 * The config each edit was sent with, by the object that made it. Until then the edit shows as it changes what is there;
 * from then on this is what it saves, whatever the cache said at the click.
 */
const sentConfigs = new WeakMap<object, SailConfig>();

/** `edit` is the object it is known by. */
type KeyedEdit = ScopeEdit & { edit: object };

const defaultsOf = (client: QueryClient, automation: string): SailConfig =>
  client.getQueryData<SailOverview>(queryKeys.sail)?.automations.find((a) => a.key === automation)?.defaults ?? {};

/** One PUT of a scope's switch and config for an automation. */
async function putScope(
  client: QueryClient,
  automation: string,
  { edit, target, mode, config }: KeyedEdit,
): Promise<SailScopeEntry[]> {
  const body: UpdateSailSettingInput = { mode };
  if (config) {
    const saved = (key: QueryKey) =>
      serverCopyOf<SailScopeEntry[]>(client, key)?.find((e) => e.automation === automation);
    // The whole config is replaced, so one that isn't loaded is read first.
    const entry =
      saved(scopeKeyOf(target)) ??
      (await api<SailScopeEntry[]>(`/api/sail/${targetPath(target)}`)).find((e) => e.automation === automation);
    const above =
      target.kind === "board"
        ? defaultsOf(client, automation)
        : (saved(queryKeys.sailScope(target.kind === "epic" ? target.projectId : null)) ?? entry)?.effectiveConfig;
    body.config = config(entry?.config ?? {}, above ?? {});
    sentConfigs.set(edit, body.config);
  }
  const entries = await api<SailScopeEntry[]>(scopeSettingPath(target, automation), { method: "PUT", body });
  // The next save is built from this, its switch too, also when a later PUT of the same edit is refused.
  const { config: sent } = body;
  savedPart(
    client,
    shownScopes(client, (key) => serverCopyOf(client, key), automation, [
      { edit, target, mode, config: sent && (() => sent) },
    ]),
  );
  // Only this automation's: the others are saved at the same time, so theirs can be older here than what is known.
  const now = entries.find((e) => e.automation === automation);
  patchServerCopy<SailScopeEntry[]>(client, scopeKeyOf(target), (known) =>
    known.map((e) => (now && e.automation === automation ? now : e)),
  );
  return entries;
}

/** Shows changes to an automation's scopes in every scope that is loaded (see `shownScopeEdits`). */
function shownScopes(client: QueryClient, read: ReadBefore, automation: string, edits: readonly KeyedEdit[]): Shown[] {
  const loaded = client
    .getQueryCache()
    .findAll({ queryKey: queryKeys.sailScopeAll })
    .flatMap(({ queryKey: [, id, epicId] }): WhereTarget[] => {
      if (typeof id !== "string" || id === queryKeys.sailModes[1]) return [];
      return [typeof epicId === "string" ? { kind: "epic", id: epicId, projectId: id } : { kind: "project", id }];
    });
  return shownScopeEdits(
    automation,
    edits.map(({ edit, target, mode, config }) => ({
      target,
      mode,
      config: config && ((current, above) => sentConfigs.get(edit) ?? config(current, above)),
    })),
    loaded,
    (target) => read<SailScopeEntry[]>(scopeKeyOf(target)),
    defaultsOf(client, automation),
  );
}

// A board or project change moves what everything below it inherits.
const readScopes = (client: QueryClient) => void client.invalidateQueries({ queryKey: queryKeys.sailScopeAll });

export interface ScopeVars {
  automation: string;
  mode?: SailMode;
  config?: ScopeConfigEdit;
}

/** Sets an automation's switch, config or both at one scope. */
export function scopeWrite(client: QueryClient, target: WhereTarget): Write<ScopeVars, SailScopeEntry[]> {
  const keyed = (vars: ScopeVars): KeyedEdit => ({ edit: vars, target, mode: vars.mode, config: vars.config });
  return {
    save: (vars) => putScope(client, vars.automation, keyed(vars)),
    shows: (vars, read) => shownScopes(client, read, vars.automation, [keyed(vars)]),
    // What the scopes below follow, and what is above it.
    dependsOnData: true,
    order: ({ automation }) => scopeOrder(automation),
    saved: () => readScopes(client),
  };
}

/** Config keys to set at a scope; undefined removes a key. */
type ConfigKeys = Record<string, unknown>;

/** What an edit does at one scope: its mode (unset keeps it) and config keys, saved together. */
export interface WhereScopeWrite {
  target: WhereTarget;
  mode?: SailMode;
  /** As a function for keys that depend on what is there (a list, a value that follows the board's). */
  config?: ConfigKeys | ((...args: Parameters<ScopeConfigEdit>) => ConfigKeys);
}

/** Config keys merged over the scope's own config. */
const patched =
  (keys: NonNullable<WhereScopeWrite["config"]>): ScopeConfigEdit =>
  (config, above) =>
    Object.fromEntries(
      Object.entries({ ...config, ...(typeof keys === "function" ? keys(config, above) : keys) }).filter(
        ([, value]) => value !== undefined,
      ),
    );

/**
 * What a switch of Where it runs comes to, given the switches and settings as they are: one row's switch can depend on
 * the board's and on its own others. Worked out at the click it would have changes in it that are refused later.
 */
export type WhereEdit = (read: ReadBefore) => readonly WhereScopeWrite[];

/** The writes each edit came to when it was last asked, which is as it is sent. */
const writesOf = new WeakMap<WhereEdit, readonly WhereScopeWrite[]>();

/** Saves an edit of an automation at several scopes, one PUT each, in order. */
export function whereWrite(client: QueryClient, automation: string): Write<WhereEdit, void> {
  const keyed = (write: WhereScopeWrite): KeyedEdit => ({
    edit: write,
    target: write.target,
    mode: write.mode,
    config: write.config && patched(write.config),
  });
  return {
    save: async (edit) => {
      for (const write of writesOf.get(edit) ?? []) await putScope(client, automation, keyed(write));
    },
    shows: (edit, read) => {
      const writes = edit(read);
      writesOf.set(edit, writes);
      return shownScopes(client, read, automation, writes.map(keyed));
    },
    dependsOnData: true,
    order: () => scopeOrder(automation),
    saved: () => readScopes(client),
  };
}

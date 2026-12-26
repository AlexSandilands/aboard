import {
  type MutationOptions,
  matchQuery,
  type Query,
  type QueryCacheNotifyEvent,
  type QueryClient,
  type QueryKey,
  replaceEqualDeep,
} from "@tanstack/react-query";

/*
 * Showing a change at once in data other things change too: a list of machines, the board, a task
 * (docs/features/live-sync.md#showing-a-change-at-once). Settings have a simpler version of their own
 * (settingsWrites.ts), since every write of one answers with all of them.
 *
 * What the server last said (its copy) is kept apart from the changes still being saved, and the cache always shows one
 * with the other on top. So an answer from before a change can't take it back, one that fails takes back only itself,
 * and two quick clicks on a switch end where the second one put it.
 */

/** What a write changes in the cache. */
export interface Shown {
  /** The one query with exactly this key. */
  queryKey: QueryKey;
  /**
   * The data with the change in it. It is applied again to every answer that arrives while the change is saved, and an
   * answer it makes no difference to is taken to have the change already. So it sets values: it never toggles or counts.
   */
  change: (data: unknown) => unknown;
}

/** `Shown` with the type of the data. */
export const shownIn = <T>(queryKey: QueryKey, change: (data: T) => T): Shown => ({
  queryKey,
  change: change as Shown["change"],
});

/** `item` with the values of `patch`, leaving out what is undefined. */
export function withValues<T extends object>(item: T, patch: { [K in keyof T]?: T[K] | undefined }): T {
  const given = Object.entries(patch).filter(([, value]) => value !== undefined);
  return given.length > 0 ? { ...item, ...Object.fromEntries(given) } : item;
}

/** `items` with `change` on the one with this id. */
export const changeItem = <T extends { id: string }>(items: T[], id: string, change: (item: T) => T): T[] =>
  items.map((item) => (item.id === id ? change(item) : item));

/** Reads a query as it was before a change: what the server last said, with only the changes made earlier. */
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- names what the key holds, as getQueryData does
export type ReadBefore = <T>(queryKey: QueryKey) => T | undefined;

interface Write {
  shows: Shown[];
  /** Works `shows` out again, for one that depends on the changes before it. */
  ask: ((read: ReadBefore) => Shown[]) | null;
  /** The queries that got data from the server while this was being saved, by hash. */
  answered: Set<string>;
}

interface Copy {
  query: Query;
  /** What the server last said, with what it has saved since; undefined while its first answer is still to come. */
  server: unknown;
  /** What the cache shows: `server` with the writes on top. */
  shown: unknown;
  /** Saved while the query was being read: that answer may be from before them. */
  settling: Write[];
}

const isIn = ({ queryKey }: Shown, query: Query): boolean => matchQuery({ queryKey, exact: true }, query);

/** The data with a write in it: the same object when it makes no difference. */
const changeIn = (write: Write, query: Query, data: unknown): unknown =>
  replaceEqualDeep(
    data,
    write.shows.reduce((d, shown) => (isIn(shown, query) ? shown.change(d) : d), data),
  );

/** The writes being saved, and the server's copy of each query they change. One per query client. */
class Overlay {
  private readonly writes = new Set<Write>();
  private readonly copies = new Map<string, Copy>();
  /** For each `order`: when its last request is over, what says so of each one, and the writes, oldest first. */
  private readonly lines = new Map<string, { over: Promise<void> | null; ends: (() => void)[]; writes: Write[] }>();
  /** The cache changes because of us, which isn't news from the server. */
  private showing = false;

  constructor(private readonly client: QueryClient) {
    client.getQueryCache().subscribe((event) => this.heard(event));
  }

  /** Shows a write in every query it is about, before it is sent. */
  begin(order: string, ask: (read: ReadBefore) => Shown[], again: boolean): Write {
    const write: Write = { shows: ask(this.before(null)), ask: again ? ask : null, answered: new Set() };
    this.writes.add(write);
    this.lineOf(order).writes.push(write);
    for (const query of this.queriesOf(write)) {
      if (query.state.data !== undefined) this.show(this.copyOf(query));
    }
    return write;
  }

  /** The server has it: it is part of the server's copy from now on. */
  saved(write: Write): void {
    this.writes.delete(write);
    for (const query of this.queriesOf(write)) {
      // Its first answer is on its way, and may be from before this.
      if (query.state.data === undefined && query.state.fetchStatus !== "idle") this.copyOf(query).settling.push(write);
    }
    for (const copy of this.copiesOf(write)) {
      if (copy.server === undefined) continue;
      const server = changeIn(write, copy.query, copy.server);
      const agreed = server === copy.server;
      copy.server = server;
      if (copy.query.state.fetchStatus !== "idle") copy.settling.push(write);
      this.show(copy);
      // An answer came in meanwhile that doesn't have it: from before it, or from after somebody else changed it back.
      // Only the server can say which.
      if (!agreed && write.answered.has(copy.query.queryHash)) this.readAgain(copy.query);
      this.tidy(copy);
    }
  }

  /** The server has a part of a write whose rest is still being saved, and may yet be refused. */
  savedPart(shows: Shown[]): void {
    this.saved({ shows, ask: null, answered: new Set() });
  }

  /** The server doesn't have it: what it last said shows again, with the writes that are still on their way. */
  failed(write: Write): void {
    this.writes.delete(write);
    for (const copy of this.copiesOf(write)) {
      this.show(copy);
      this.tidy(copy);
    }
    // The answer may have been lost rather than the change, and the copy may be old by now.
    for (const query of this.queriesOf(write)) this.readAgain(query);
  }

  /** Sends one request at a time for each `order`, the first at once. The next waits for `next`. */
  inOrder<T>(order: string, send: () => Promise<T>): Promise<T> {
    const line = this.lineOf(order);
    const before = line.over;
    line.over = new Promise((resolve) => line.ends.push(resolve));
    const sendNow = () => {
      this.askAgain(line.writes);
      return send();
    };
    return before ? before.then(sendNow) : sendNow();
  }

  /**
   * Has the writes of one order say again where they show, none of them being sent yet: one before them may have been
   * refused, or the data changed by somebody else. The first of them now reads only what the server has.
   */
  private askAgain(writes: readonly Write[]): void {
    const changed = new Set<Query>();
    for (const write of writes) {
      if (!write.ask) continue;
      const before = this.queriesOf(write);
      write.shows = write.ask(this.before(write));
      for (const query of [...before, ...this.queriesOf(write)]) changed.add(query);
    }
    for (const query of changed) {
      if (query.state.data === undefined) continue;
      const copy = this.copyOf(query);
      this.show(copy);
      this.tidy(copy);
    }
  }

  /** Reads queries with the writes made before this one in them, or all of them for one still to begin. */
  private before(write: Write | null): ReadBefore {
    const writes = [...this.writes];
    const earlier = write ? writes.slice(0, writes.indexOf(write)) : writes;
    // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- as ReadBefore has it
    return <T>(queryKey: QueryKey) => {
      const query = this.client.getQueryCache().find({ queryKey, exact: true });
      const server = this.serverCopy(queryKey);
      if (!query || server === undefined) return undefined;
      return earlier.reduce<unknown>((data, other) => changeIn(other, query, data), server) as T;
    };
  }

  private lineOf(order: string) {
    let line = this.lines.get(order);
    if (!line) {
      line = { over: null, ends: [], writes: [] };
      this.lines.set(order, line);
    }
    return line;
  }

  /** The oldest request of this order is over, and the server's copy says how it went. */
  next(order: string): void {
    const line = this.lines.get(order);
    if (!line) return;
    line.writes.shift();
    line.ends.shift()?.();
    if (line.writes.length === 0) this.lines.delete(order);
  }

  /** What the server last said of a query, without what is still being saved. */
  serverCopy(queryKey: QueryKey): unknown {
    const query = this.client.getQueryCache().find({ queryKey, exact: true });
    return query && (this.copies.get(query.queryHash)?.server ?? query.state.data);
  }

  /** Changes the server's copy of a query some write is showing in; false when none is. */
  patchServer(queryKey: QueryKey, change: (data: unknown) => unknown): boolean {
    const query = this.client.getQueryCache().find({ queryKey, exact: true });
    const copy = query && this.copies.get(query.queryHash);
    // Before its first answer there is nothing to change yet.
    if (!copy || copy.server === undefined) return false;
    copy.server = change(copy.server);
    this.answered(copy);
    this.show(copy, Date.now());
    return true;
  }

  private heard(event: QueryCacheNotifyEvent): void {
    const { query } = event;
    if (event.type === "removed") this.copies.delete(query.queryHash);
    if (event.type !== "updated" || this.showing) return;
    const { action } = event;
    const { data } = query.state;
    let copy = this.copies.get(query.queryHash);
    if (action.type === "fetch" && copy) {
      // A read that starts now comes after what was saved before it.
      copy.settling = [];
      this.tidy(copy);
      return;
    }
    if (action.type !== "success" && action.type !== "setState" && action.type !== "error") return;
    if (data === undefined) {
      this.copies.delete(query.queryHash);
      return;
    }
    const read = action.type === "success" && !action.manual;
    if (action.type === "error" || (!read && data === copy?.shown)) {
      // Nothing new. A read that failed or was called off has no answer left to come.
      if (copy && query.state.fetchStatus === "idle") {
        copy.settling = [];
        this.tidy(copy);
      }
      return;
    }
    if (!copy && ![...this.writes].some((write) => this.isAbout(write, query))) return;
    copy ??= this.copyOf(query);
    copy.server = data;
    this.answered(copy);
    let older = false;
    if (read) {
      const settling = copy.settling;
      copy.settling = [];
      const server = settling.reduce((d, write) => changeIn(write, query, d), data);
      older = replaceEqualDeep(data, server) !== data;
      copy.server = server;
    }
    this.show(copy);
    if (older) this.readAgain(query);
    this.tidy(copy);
  }

  private show(copy: Copy, updatedAt = copy.query.state.dataUpdatedAt): void {
    const { query } = copy;
    if (copy.server === undefined) return;
    const { isInvalidated } = query.state;
    const next = [...this.writes].reduce<unknown>((data, write) => changeIn(write, query, data), copy.server);
    copy.shown = query.state.data;
    if (next === query.state.data) return;
    this.showing = true;
    try {
      // A change of ours doesn't make the data any newer than the server's answer was.
      this.client.setQueryData(query.queryKey, next, { updatedAt });
      if (isInvalidated) query.invalidate();
    } finally {
      this.showing = false;
    }
    copy.shown = query.state.data;
  }

  private readAgain(query: Query): void {
    void this.client.invalidateQueries({ queryKey: query.queryKey, exact: true });
  }

  /** Every write still on its way that this query shows has had an answer since. */
  private answered(copy: Copy): void {
    for (const write of this.writes) if (this.isAbout(write, copy.query)) write.answered.add(copy.query.queryHash);
  }

  private isAbout(write: Write, query: Query): boolean {
    return write.shows.some((shown) => isIn(shown, query));
  }

  private queriesOf(write: Write): Query[] {
    const cache = this.client.getQueryCache();
    const found = write.shows.flatMap(({ queryKey }) => cache.findAll({ queryKey, exact: true }));
    return [...new Set(found)];
  }

  private copiesOf(write: Write): Copy[] {
    return this.queriesOf(write).flatMap((query) => this.copies.get(query.queryHash) ?? []);
  }

  private copyOf(query: Query): Copy {
    let copy = this.copies.get(query.queryHash);
    if (!copy) {
      copy = { query, server: query.state.data, shown: query.state.data, settling: [] };
      this.copies.set(query.queryHash, copy);
    }
    return copy;
  }

  /** Forgets a copy once the cache says the same. */
  private tidy(copy: Copy): void {
    if (copy.settling.length > 0) return;
    for (const write of this.writes) if (this.isAbout(write, copy.query)) return;
    this.copies.delete(copy.query.queryHash);
  }
}

const overlays = new WeakMap<QueryClient, Overlay>();

function overlayOf(client: QueryClient): Overlay {
  let overlay = overlays.get(client);
  if (!overlay) {
    overlay = new Overlay(client);
    overlays.set(client, overlay);
  }
  return overlay;
}

/** How one kind of change is saved, and what it shows until the server has it. */
export interface AtOnce<Vars, Result> {
  save: (vars: Vars) => Promise<Result>;
  /** Where the change shows, asked for at the click. `read` gives the data it is made to. */
  shows: (vars: Vars, read: ReadBefore) => Shown[];
  /**
   * What the change is depends on the data, so `shows` is asked again as it is sent, and whenever one before it in the
   * same order has been: by then `read` has only what the server has, and `save` sends what came of that.
   */
  dependsOnData?: boolean;
  /** Changes with the same order reach the server one after another, as they were made: name what they change. */
  order: (vars: Vars) => string;
  /** The server has it. Its events refetch what is shown, so this is for what no event covers. */
  saved?: (result: Result, vars: Vars) => void;
  /** It was refused or never arrived, and shows as it was again: say so, or the control seems to move by itself. */
  failed: (error: Error, vars: Vars) => void;
}

/** The mutation for a switch, a choice or a number: it shows its new value inside `mutate`, and goes back if it fails. */
export function atOnceOptions<Vars, Result>(
  client: QueryClient,
  { save, shows, dependsOnData = false, order, saved, failed }: AtOnce<Vars, Result>,
): MutationOptions<Result, Error, Vars, Write> {
  const overlay = overlayOf(client);
  return {
    mutationFn: (vars) => overlay.inOrder(order(vars), () => save(vars)),
    // Not async: the cache has to change inside mutate(), or the control moves back for a moment.
    onMutate: (vars) => overlay.begin(order(vars), (read) => shows(vars, read), dependsOnData),
    // Here rather than in mutate()'s options: those only run for the latest call.
    onSuccess: (result, vars, write) => {
      overlay.saved(write);
      overlay.next(order(vars));
      saved?.(result, vars);
    },
    onError: (error, vars, write) => {
      // Without one the change never got as far as being sent.
      if (write) {
        overlay.failed(write);
        overlay.next(order(vars));
      }
      failed(error, vars);
    },
  };
}

/**
 * Changes a cached query with news from the server (an event, a reply), as `setQueryData` does with a function. That
 * one reads what is shown, so changes still being saved would count as the server's.
 */
export function patchServerCopy<T>(client: QueryClient, queryKey: QueryKey, change: (data: T) => T): void {
  if (overlays.get(client)?.patchServer(queryKey, change as Shown["change"])) return;
  client.setQueryData<T>(queryKey, (data) => (data === undefined ? data : change(data)));
}

/**
 * For a change that takes several requests: the server has what `shows` says, whatever becomes of the rest. The next
 * change starts from it, and a read that began before it can't take it back.
 */
export const savedPart = (client: QueryClient, shows: Shown[]): void => overlayOf(client).savedPart(shows);

/** What the server last said of a query, for a save that has to send more than its own change. */
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- names what the key holds, as getQueryData does
export const serverCopyOf = <T>(client: QueryClient, queryKey: QueryKey): T | undefined =>
  (overlays.get(client)?.serverCopy(queryKey) ?? client.getQueryData(queryKey)) as T | undefined;

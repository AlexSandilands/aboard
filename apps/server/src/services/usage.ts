import {
  assertNever,
  addTokenUsage,
  EMPTY_TOKEN_USAGE,
  costAtPrice,
  MODEL_PRICES_AS_OF,
  type ModelPrice,
  type PriceSource,
  type PriceTable,
  resolveModelPrice,
  totalTokens,
  type AgentHarness,
  type CostSource,
  type TaskLink,
  type TaskUsage,
  type TaskUsageRow,
  type UsageModelLine,
} from "@repo/contracts";
import { setImmediate } from "node:timers/promises";
import { claudeUsageReader } from "../integrations/usage/claudeUsage.ts";
import { codexUsageReader } from "../integrations/usage/codexUsage.ts";
import type { RunModelUsage } from "../integrations/usage/runUsage.ts";
import type { T3ThreadUsage } from "../integrations/usage/t3Usage.ts";
import { createUsageLocator, type UsageLocator } from "../integrations/usage/usageLocator.ts";
import {
  fileSize,
  localDay,
  readUsageFile,
  type FileCursor,
  type UsageFile,
  type UsageReader,
} from "../integrations/usage/usageFiles.ts";
import { toLink } from "../db/repos/links.ts";
import type { SessionKey, UsageRow } from "../db/repos/sessionUsage.ts";
import type { Core } from "./core.ts";

// Token usage per session, thread and board run (docs/features/token-usage.md): read incrementally from the files
// agents write, stored per day and model, and priced when read.

/** A task's card is refreshed at most this often because of usage, so a busy session doesn't flood browsers. */
export const USAGE_TOUCH_MS = 60_000;

export interface UsageDirs {
  claudeDir: string;
  codexHome: string;
}

/** A headless run's usage, as its own output reported it. */
export interface RunUsageRecord {
  harness: AgentHarness;
  /** Its session, when it has one: a run whose session has a transcript is counted from that instead. */
  sessionId: string | null;
  runId: string;
  taskId: string | null;
  /** What it was for: an automation id or one of the board's own runs (review, import, ask). */
  purpose: string;
  /** The model it ran on, for output that doesn't name one (Codex). */
  model: string | null;
  usage: readonly RunModelUsage[];
  costUsd: number | null;
  /** When it ended. */
  at: string;
  /**
   * Run on a connected machine, which reads the session's files itself and reports them (activity reports): no files
   * here are looked for, and nothing is stored when that machine has reported the session already.
   */
  fromMachine?: boolean;
}

/**
 * One stored row as the stats count it (token-usage.md): the task it counts under (the session's first linking task,
 * or the run's own task), the harness bucket (a session behind any linked T3 thread counts as T3 threads, whichever
 * was linked first), the automation it was for
 * (a run's purpose, or the Sail run that owns its session) and its cost (null without a price).
 */
export interface AttributedUsage {
  row: UsageRow;
  taskId: string | null;
  /** The link it counts through (the task's first link to the session or a thread behind it); null for a run's row. */
  linkId: string | null;
  harness: string;
  purpose: string | null;
  /** A Sail automation spent it, not a run the user started or the board's reviewer. */
  sail: boolean;
  costUsd: number | null;
  tokens: number;
}

/**
 * Purposes of the board's own runs that aren't Sail's: the local reviewer, issue import, Settings questions,
 * project checklists.
 */
export const BOARD_RUN_PURPOSES: ReadonlySet<string> = new Set(["review", "import", "ask", "checklist"]);

/** A session or thread as a board that reads this machine's activity is sent it, whole (UsageService.report). */
export interface UsageReport {
  /** A session, or a thread as `{harness: "t3", sessionId: threadId}`. */
  key: SessionKey;
  /** Every row stored for it: a thread's own turns and the rows of each session behind it. */
  rows: UsageRow[];
  /** A thread's: the provider sessions behind it. */
  behind: SessionKey[];
}

export interface UsageService {
  /**
   * Reads what was appended to an agent session's files since the last read; true when anything was added. Reads of
   * one session wait for each other, so no line is counted twice. `fresh` searches for its files even when they
   * weren't found lately (a link just made); `eager`, sooner than the hour (`UsageLocator.files`).
   */
  scanSession(ref: {
    harness: AgentHarness;
    sessionId: string;
    cwd?: string | null;
    fresh?: boolean;
    eager?: boolean;
  }): Promise<boolean>;
  /** Reads a T3 thread: each provider session behind it from its transcript, else from T3's turns. */
  scanThread(threadId: string): Promise<boolean>;
  /** Stores a headless run's own usage, unless its session has a transcript (which is read instead). */
  recordRun(run: RunUsageRecord): Promise<void>;
  /** Reads every linked session and thread again (archived tasks included). */
  sweep(): Promise<void>;
  /**
   * For the board that reads this machine's activity (`activity.read`): reads each session and thread again, and
   * answers those with a row written at or after `since` (every one, with none), each with all its rows.
   */
  report(input: {
    sessions: ReadonlyArray<{ harness: AgentHarness; sessionId: string; cwd: string | null }>;
    threads: readonly string[];
    since: string | null;
  }): Promise<UsageReport[]>;
  /** A task's usage: every session and thread it links, in full, and its board runs. Null when there is none. */
  taskUsage(taskId: string): TaskUsage | null;
  /** Every row used on the local days `[fromDay, toDay)`, attributed and priced once for stats and board_logbook. */
  attributed(fromDay: string, toDay: string): AttributedUsage[];
  /** Where prices come from now: LiteLLM's fetched list or the built-in table. */
  prices(): PriceSource;
  /** Cost of rows in the board's price table; null when the model has no price. */
  rowCost(row: Pick<UsageRow, "model" | "tokens" | "reportedCostUsd" | "source">): number | null;
  /** Stops the deferred card refreshes (shutdown, tests). */
  stop(): void;
}

/** The fetched LiteLLM table pricing uses now (null: the built-in table only) and where prices come from. */
export type ModelPrices = () => { table: PriceTable | null; source: PriceSource };

const BUILT_IN_ONLY: ModelPrices = () => ({
  table: null,
  source: { source: "built_in", asOf: MODEL_PRICES_AS_OF, status: "unavailable" },
});

type StoredCursor = { guard: string; s: unknown };

const readerFor = (harness: AgentHarness, sessionId: string): UsageReader<unknown> | null => {
  switch (harness) {
    case "claude-code":
      return claudeUsageReader(sessionId);
    case "codex":
      return codexUsageReader;
    case "copilot-cli":
    case "antigravity":
      return null;
    default:
      return assertNever(harness, "harness");
  }
};

export function createUsageService(
  core: Core,
  deps: {
    dirs: UsageDirs;
    /** Fetches a T3 thread's usage; null when T3 Code can't be asked (not running, no token). */
    fetchThread?: (threadId: string) => Promise<T3ThreadUsage | null>;
    modelPrices?: ModelPrices;
    /** Shared with the machine's other stores, on a runner; this one's own unless set. */
    locator?: UsageLocator;
  },
): UsageService {
  const modelPrices = deps.modelPrices ?? BUILT_IN_ONLY;
  const { repos } = core;
  const usage = repos.sessionUsage;
  const touchedAt = new Map<string, number>();
  const pending = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | null = null;

  const flush = () => {
    timer = null;
    const ids = [...pending];
    pending.clear();
    const now = core.now().getTime();
    core.write((fx) => {
      for (const id of ids) {
        if (!repos.tasks.getAny(id)) continue;
        touchedAt.set(id, now);
        fx.task(id);
      }
    });
  };

  /** Marks tasks' cards changed, at most once a minute each; a later change waits for its minute. */
  const touch = (taskIds: readonly string[]) => {
    const now = core.now().getTime();
    const due: string[] = [];
    for (const id of taskIds) {
      const last = touchedAt.get(id) ?? 0;
      if (now - last >= USAGE_TOUCH_MS) due.push(id);
      else pending.add(id);
    }
    if (due.length > 0) {
      core.write((fx) => {
        for (const id of due) {
          touchedAt.set(id, now);
          fx.task(id);
        }
      });
    }
    if (pending.size > 0 && !timer) {
      timer = setTimeout(flush, USAGE_TOUCH_MS);
      timer.unref?.();
    }
  };

  const locator = deps.locator ?? createUsageLocator(deps.dirs, () => core.now().getTime());
  /** Bumped by stop(), so a sweep that started before it stops at its next session. */
  let sweepGeneration = 0;

  /**
   * Runs `fn` after every earlier call with the same key has settled. A read takes its cursor before awaiting the
   * file, so two reads of one session at once would both start from it and count the same lines twice.
   */
  const locks = new Map<string, Promise<unknown>>();
  const exclusive = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const run = (locks.get(key) ?? Promise.resolve()).then(fn);
    const settled = run.catch(() => undefined);
    locks.set(key, settled);
    void settled.finally(() => {
      if (locks.get(key) === settled) locks.delete(key);
    });
    return run;
  };

  /** Reads a session's files; null when it has none here. */
  const readSession = (
    harness: AgentHarness,
    sessionId: string,
    cwd: string | null | undefined,
    look: { fresh?: boolean; eager?: boolean } = {},
  ): Promise<boolean | null> => {
    const id = sessionId.toLowerCase();
    const reader = readerFor(harness, id);
    if (!reader) return Promise.resolve(null);
    return exclusive(`${harness}:${id}`, async () => {
      const files = await locator.files(harness, id, cwd, look);
      if (files.length === 0) return null;
      return readFiles({ harness, sessionId: id }, files, reader);
    });
  };

  /** Reads each file from its stored cursor and stores what it added. Only under the session's lock. */
  const readFiles = async (
    key: SessionKey,
    files: readonly UsageFile[],
    reader: UsageReader<unknown>,
  ): Promise<boolean> => {
    let added = false;
    for (const file of files) {
      const stored = usage.cursor(key, file.sourceFile);
      const size = await fileSize(file.path);
      // Unchanged since the last read: nothing to open.
      if (stored && size === stored.size && size === stored.offset) continue;
      const state = stored?.state as StoredCursor | null;
      const cursor: FileCursor<unknown> | null =
        stored && state ? { offset: stored.offset, size: stored.size, guard: state.guard, state: state.s } : null;
      const read = await readUsageFile(file.path, cursor, reader);
      if (!read) continue;
      const rows = read.buckets.map((b): UsageRow => ({
        ...key,
        sourceFile: file.sourceFile,
        day: b.day,
        model: b.model,
        source: "transcript",
        taskId: null,
        purpose: null,
        tokens: b.tokens,
        reportedCostUsd: null,
      }));
      core.write(() => {
        if (read.restarted || !stored) usage.replaceFile(key, file.sourceFile, rows);
        else usage.add(rows);
        usage.setCursor(key, file.sourceFile, {
          offset: read.cursor.offset,
          size: read.cursor.size,
          state: { guard: read.cursor.guard, s: read.cursor.state } satisfies StoredCursor,
        });
        // The transcript is the session's one source: drop what a run reported for it.
        if (rows.length > 0) usage.deleteOtherSources(key, "transcript");
      });
      if (rows.length > 0 || read.restarted) added = true;
    }
    return added;
  };

  const scanSession: UsageService["scanSession"] = async ({ harness, sessionId, cwd, fresh, eager }) => {
    const added =
      (await readSession(harness, sessionId, cwd, { fresh: fresh === true, eager: eager === true })) ?? false;
    if (added) touch(usage.tasksForSession({ harness, sessionId: sessionId.toLowerCase() }).map((t) => t.id));
    return added;
  };

  const scanThread: UsageService["scanThread"] = (threadId) => exclusive(`t3:${threadId}`, () => readThread(threadId));

  const readThread = async (threadId: string): Promise<boolean> => {
    const thread = await deps.fetchThread?.(threadId).catch(() => null);
    if (!thread) return false;
    const behind: SessionKey[] = [];
    const fallback: UsageRow[] = [];
    let added = false;
    const t3Key: SessionKey = { harness: "t3", sessionId: threadId };
    for (const provider of thread.providerThreads) {
      const native =
        provider.harness && provider.nativeId
          ? { harness: provider.harness, sessionId: provider.nativeId.toLowerCase() }
          : null;
      // A transcript read before stays the source once its file is gone (Claude Code's 30-day cleanup): falling back
      // to T3's turns then would count the same turns twice.
      const readBefore = native !== null && usage.cursorFiles(native).length > 0;
      // T3 doesn't say where a provider session ran, so with no cwd only the full search can find a Claude transcript:
      // one early miss mustn't leave the thread on T3's turns for an hour.
      const fromTranscript = native
        ? await readSession(native.harness, provider.nativeId!, null, { eager: !readBefore })
        : null;
      if (provider.harness && provider.nativeId && (fromTranscript !== null || readBefore)) {
        behind.push({ harness: provider.harness, sessionId: provider.nativeId });
        added ||= fromTranscript ?? false;
        continue;
      }
      // No transcript here (a remote T3, a cleaned-up file) or no reader for its driver: T3's own turns.
      for (const bucket of thread.turns.get(provider.id) ?? []) {
        fallback.push({
          ...t3Key,
          sourceFile: provider.id,
          day: bucket.day,
          model: bucket.model,
          source: "t3_turn",
          taskId: null,
          purpose: null,
          tokens: bucket.tokens,
          reportedCostUsd: null,
        });
      }
    }
    core.write(() => {
      const before = JSON.stringify(
        usage.rowsForSessions([t3Key]).map((r) => [r.sourceFile, r.day, r.model, r.tokens]),
      );
      // T3's turns are a running total: replace them whole on each read.
      for (const file of new Set(usage.rowsForSessions([t3Key]).map((r) => r.sourceFile)))
        usage.replaceFile(t3Key, file, []);
      usage.add(fallback);
      if (fallback.length > 0) behind.push(t3Key);
      usage.setThreadSessions(threadId, behind);
      const after = JSON.stringify(usage.rowsForSessions([t3Key]).map((r) => [r.sourceFile, r.day, r.model, r.tokens]));
      if (before !== after) added = true;
    });
    if (added) touch(usage.tasksForThread(threadId).map((t) => t.id));
    return added;
  };

  const recordRun: UsageService["recordRun"] = async (run) => {
    if (run.usage.length === 0 && run.costUsd === null) return;
    // A run on a machine whose activity report brought its session already: counted from that, never twice, whichever
    // came first.
    if (run.fromMachine && run.sessionId && usage.reportedByMachine(run.harness, run.sessionId)) return;
    // A run whose session keeps a transcript here is counted from it, never twice.
    if (
      !run.fromMachine &&
      run.sessionId &&
      (await locator.files(run.harness, run.sessionId.toLowerCase(), null, { fresh: true })).length > 0
    ) {
      await scanSession({ harness: run.harness, sessionId: run.sessionId });
      return;
    }
    const day = localDay(run.at) ?? localDay(core.now().toISOString())!;
    const key: SessionKey = { harness: run.harness, sessionId: (run.sessionId ?? run.runId).toLowerCase() };
    const lines = run.usage.length > 0 ? run.usage : [{ model: run.model, tokens: EMPTY_TOKEN_USAGE }];
    const rows = lines.map((line, i): UsageRow => ({
      ...key,
      sourceFile: "",
      day,
      model: line.model ?? run.model ?? "",
      source: "run_output",
      taskId: run.taskId,
      purpose: run.purpose,
      tokens: line.tokens,
      // The run's whole reported cost goes on its first line, so the sum stays right.
      reportedCostUsd: i === 0 ? run.costUsd : null,
    }));
    core.write(() => usage.replaceFile(key, "", rows));
    if (run.taskId) touch([run.taskId]);
  };

  const sweep: UsageService["sweep"] = async () => {
    // stop() ends a sweep in flight: on shutdown the database closes behind it.
    const generation = sweepGeneration;
    const { sessions, threads } = usage.linkedSources();
    // A turn of the event loop after each session and thread, so requests aren't held up behind the whole sweep.
    for (const s of sessions) {
      if (generation !== sweepGeneration) return;
      if (s.harness === "t3") continue;
      try {
        await scanSession({ harness: s.harness, sessionId: s.sessionId, cwd: s.cwd });
      } catch {
        // One unreadable file doesn't stop the rest.
      }
      await setImmediate();
    }
    // Every linked thread, not only ones never read: the live T3 poll runs only while a browser is connected and
    // remembers status only in memory, so turns taken with no board open or across a restart are caught here. The
    // provider transcripts behind a thread are re-read with it (unchanged files are skipped by size).
    for (const threadId of threads) {
      if (generation !== sweepGeneration) return;
      try {
        await scanThread(threadId);
      } catch {
        // One thread T3 can't serve doesn't stop the rest.
      }
      await setImmediate();
    }
  };

  const report: UsageService["report"] = async ({ sessions, threads, since }) => {
    const out: UsageReport[] = [];
    const changed = (keys: readonly SessionKey[]) =>
      since === null || keys.some((key) => usage.changedSince(key, since));
    for (const s of sessions) {
      const key: SessionKey = { harness: s.harness, sessionId: s.sessionId.toLowerCase() };
      try {
        // Not `fresh`: a machine is asked for every session its board links, those cleaned up long ago too, and searching
        // for each means the whole tree of transcripts.
        await scanSession({ ...s, eager: true });
      } catch {
        // A file it can't read now is read next time; what is stored still goes.
      }
      if (changed([key])) out.push({ key, rows: usage.rowsForSessions([key]), behind: [] });
      await setImmediate();
    }
    for (const threadId of threads) {
      try {
        await scanThread(threadId);
      } catch {
        // T3 Code not answering now: what is stored still goes.
      }
      const key: SessionKey = { harness: "t3", sessionId: threadId };
      const behind = usage.threadSessions(threadId);
      const keys = [key, ...behind.filter((b) => b.harness !== "t3" || b.sessionId !== threadId)];
      if (changed(keys)) out.push({ key, rows: usage.rowsForSessions(keys), behind });
      await setImmediate();
    }
    return out;
  };

  /**
   * Prices for one read, with the fetched table, if any. Each model is looked up once: that goes through the whole
   * table, and a read of every row names the same few models thousands of times.
   */
  type Pricer = (model: string | null, tokens: UsageRow["tokens"]) => number | null;
  const pricer = (table: PriceTable | null = modelPrices().table): Pricer => {
    const found = new Map<string | null, ModelPrice | null>();
    return (model, tokens) => {
      let price = found.get(model);
      if (price === undefined) found.set(model, (price = resolveModelPrice(model, table)));
      return price && costAtPrice(price, tokens);
    };
  };

  const rowCost: UsageService["rowCost"] = (row) =>
    row.source === "run_output" && row.reportedCostUsd !== null
      ? row.reportedCostUsd
      : pricer()(row.model || null, row.tokens);

  const attributed: UsageService["attributed"] = (fromDay, toDay) => {
    const owners = usage.owners();
    const automations = usage.runAutomations();
    const price = pricer();
    return usage.rowsBetween(fromDay, toDay).map((row) => {
      const owner = row.taskId
        ? { taskId: row.taskId, viaThread: false, linkId: null }
        : (owners.get(`${row.harness}:${row.sessionId}`) ?? null);
      const t = row.tokens;
      const purpose = row.purpose ?? automations.get(row.sessionId) ?? null;
      return {
        row,
        taskId: owner?.taskId ?? null,
        linkId: owner?.linkId ?? null,
        harness: row.harness === "t3" || owner?.viaThread ? "t3_thread" : row.harness,
        purpose,
        sail: purpose !== null && !BOARD_RUN_PURPOSES.has(purpose),
        costUsd:
          row.source === "run_output" && row.reportedCostUsd !== null
            ? row.reportedCostUsd
            : price(row.model || null, t),
        tokens: t.input + t.output + t.cacheRead + t.cacheWrite5m + t.cacheWrite1h,
      };
    });
  };

  /** One task-usage row from stored rows: per model, priced, with what it cost in total. */
  const buildRow = (
    base: Pick<
      TaskUsageRow,
      | "key"
      | "kind"
      | "harness"
      | "sessionId"
      | "linkId"
      | "label"
      | "threadTitle"
      | "purpose"
      | "sharedWith"
      | "machine"
    >,
    rows: readonly UsageRow[],
    untracked: boolean,
    price: Pricer,
  ): TaskUsageRow => {
    const byModel = new Map<string, UsageModelLine>();
    let reported = 0;
    let anyReported = false;
    for (const row of rows) {
      const model = row.model || null;
      // Per provider too: a thread that switched from Claude Code to Codex shows each.
      const key = `${row.harness}\0${row.model}`;
      const line = byModel.get(key) ?? { harness: row.harness, model, tokens: EMPTY_TOKEN_USAGE, costUsd: null };
      line.tokens = addTokenUsage(line.tokens, row.tokens);
      byModel.set(key, line);
      if (row.source === "run_output" && row.reportedCostUsd !== null) {
        reported += row.reportedCostUsd;
        anyReported = true;
      }
    }
    // Largest first, so the model column names the one that did most of the work.
    const models = [...byModel.values()]
      .map((line) => ({ ...line, costUsd: price(line.model, line.tokens) }))
      .sort((a, b) => totalTokens(b.tokens) - totalTokens(a.tokens));
    const tokens = models.reduce((sum, m) => addTokenUsage(sum, m.tokens), EMPTY_TOKEN_USAGE);
    const unpricedTokens = models.filter((m) => m.costUsd === null).reduce((n, m) => n + totalTokens(m.tokens), 0);
    const estimated = models.filter((m) => m.costUsd !== null);
    const costSource: CostSource = anyReported ? "reported" : estimated.length > 0 ? "estimated" : "unknown";
    const costUsd = anyReported
      ? reported
      : estimated.length > 0
        ? estimated.reduce((n, m) => n + m.costUsd!, 0)
        : null;
    const days = rows.map((r) => r.day).sort();
    return {
      ...base,
      source: rows[0]?.source ?? (base.kind === "run" ? "run_output" : "transcript"),
      models,
      tokens,
      costUsd,
      costSource,
      unpricedTokens: anyReported ? 0 : unpricedTokens,
      untracked,
      lastDay: days.at(-1) ?? null,
    };
  };

  const taskUsage: UsageService["taskUsage"] = (taskId) => {
    const task = repos.tasks.getAny(taskId);
    if (!task) return null;
    const links = repos.links.forTasks([taskId]).map(toLink);
    const { table, source: prices } = modelPrices();
    const price = pricer(table);
    const result: TaskUsageRow[] = [];
    const shown = new Set<string>();
    const others = (list: Array<{ id: string; number: number }>) =>
      list.filter((t) => t.id !== taskId).map((t) => t.number);

    const idOf = (k: SessionKey) => `${k.harness}:${k.sessionId.toLowerCase()}`;
    const sessionKeyOf = (link: TaskLink): SessionKey | null =>
      link.kind === "agent_session" && link.ref.sessionId
        ? { harness: link.ref.harness, sessionId: link.ref.sessionId.toLowerCase() }
        : null;

    // The sessions each linked thread covers, worked out before the pass so a session linked before its thread is
    // still folded into the thread's row. A session behind two linked threads goes to the first.
    const covered = new Map<string, SessionKey[]>();
    const coveredBy = new Map<string, string>();
    for (const link of links) {
      if (link.kind !== "t3_thread" || covered.has(link.ref.threadId)) continue;
      const keys = usage.threadSessions(link.ref.threadId).filter((k) => !coveredBy.has(idOf(k)));
      keys.forEach((k) => coveredBy.set(idOf(k), link.ref.threadId));
      covered.set(link.ref.threadId, keys);
    }

    // One pass in link order: a session behind a linked thread shows as part of that thread's row (it ran in T3 Code,
    // the agent only linked its own session too), every other session as its own row.
    for (const link of links) {
      const key = sessionKeyOf(link);
      if (key && link.kind === "agent_session") {
        const id = idOf(key);
        if (shown.has(id) || coveredBy.has(id)) continue;
        shown.add(id);
        const rows = usage.rowsForSessions([key]);
        result.push(
          buildRow(
            {
              key: id,
              kind: "session",
              harness: key.harness,
              sessionId: key.sessionId,
              linkId: link.id,
              label: link.label ?? link.snapshot?.title ?? null,
              threadTitle: null,
              purpose: null,
              machine: link.ref.machine?.name ?? null,
              sharedWith: others(usage.tasksForSession(key)),
            },
            rows,
            // A harness the board has no reader for (Copilot CLI, Antigravity: token-usage.md) says not tracked.
            rows.length === 0 && key.harness !== "t3" && readerFor(key.harness, key.sessionId) === null,
            price,
          ),
        );
        continue;
      }
      if (link.kind !== "t3_thread") continue;
      const threadId = link.ref.threadId;
      const rowKey = `t3:${threadId}`;
      const keys = covered.get(threadId) ?? [];
      // Not scanned yet (or nothing behind it): no row, and a session linked from it keeps its own row meanwhile.
      if (keys.length === 0 || shown.has(rowKey)) continue;
      shown.add(rowKey);
      keys.forEach((k) => shown.add(idOf(k)));
      const ids = new Set(keys.map(idOf));
      // An agent in the thread that linked its own session usually labelled it ("Planning #169"): that names the row
      // better than the thread's long title, which moves to threadTitle. Several different labels: the thread's title.
      const labels = new Set(
        links.flatMap((l) => {
          const k = sessionKeyOf(l);
          return k && ids.has(idOf(k)) && l.label ? [l.label] : [];
        }),
      );
      const title = link.snapshot?.title ?? link.label ?? null;
      const sessionLabel = labels.size === 1 ? [...labels][0]! : null;
      const sharedWith = new Set([
        ...others(usage.tasksForThread(threadId)),
        ...keys.flatMap((k) => others(usage.tasksForSession(k))),
      ]);
      result.push(
        buildRow(
          {
            key: rowKey,
            kind: "thread",
            harness: "t3",
            sessionId: threadId,
            linkId: link.id,
            label: sessionLabel ?? title,
            threadTitle: sessionLabel !== null && title !== sessionLabel ? title : null,
            purpose: null,
            sharedWith: [...sharedWith].sort((a, b) => a - b),
          },
          usage.rowsForSessions(keys),
          false,
          price,
        ),
      );
    }
    const runs = new Map<string, UsageRow[]>();
    for (const row of usage.rowsForTask(taskId)) {
      const id = `${row.harness}:${row.sessionId}`;
      if (shown.has(id.toLowerCase())) continue;
      runs.set(id, [...(runs.get(id) ?? []), row]);
    }
    for (const [id, rows] of runs) {
      result.push(
        buildRow(
          {
            key: id,
            kind: "run",
            harness: rows[0]!.harness,
            sessionId: rows[0]!.sessionId,
            linkId: null,
            label: null,
            threadTitle: null,
            purpose: rows[0]!.purpose,
            machine: rows[0]!.machineId
              ? (repos.fleet.get(rows[0]!.machineId)?.name ?? "a machine no longer connected")
              : null,
            sharedWith: [],
          },
          rows,
          false,
          price,
        ),
      );
    }
    if (result.length === 0) return null;
    const tokens = result.reduce((sum, r) => addTokenUsage(sum, r.tokens), EMPTY_TOKEN_USAGE);
    const priced = result.filter((r) => r.costUsd !== null);
    const costSource: CostSource =
      priced.length === 0 ? "unknown" : priced.every((r) => r.costSource === "reported") ? "reported" : "estimated";
    return {
      rows: result,
      tokens,
      costUsd: priced.length === 0 ? null : priced.reduce((n, r) => n + r.costUsd!, 0),
      costSource,
      unpricedTokens: result.reduce((n, r) => n + r.unpricedTokens, 0),
      prices,
    };
  };

  return {
    scanSession,
    scanThread,
    recordRun,
    sweep,
    report,
    taskUsage,
    rowCost,
    attributed,
    prices: () => modelPrices().source,
    stop() {
      if (timer) clearTimeout(timer);
      timer = null;
      pending.clear();
      sweepGeneration += 1;
    },
  };
}

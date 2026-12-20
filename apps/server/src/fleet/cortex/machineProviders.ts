import {
  ASK_SETTINGS_OPERATION,
  AskSettingsResult,
  limitProviders,
  PARTS_ON_CONNECT,
  PROVIDER_REPORT_FRESH_MS,
  ProviderReportPart,
  type AgentHarness,
  type AgentModel,
  type AgentModels,
  type AgentModelsStatus,
  type AskSettingsInput,
  type BoardEvent,
  type MachineProviderReport,
  type MachineProviders,
  type MachineProvidersResponse,
  type ProviderId,
  type ProviderLimitsResponse,
  type ProvidersStatus,
  type StoredReportPart,
} from "@repo/contracts";
import type { MachineRecord } from "../../db/repos/fleet.ts";
import type { Services } from "../../services/types.ts";
import { messageOf, type Logger } from "../../integrations/util.ts";
import { SettingsRefusedError, type MachineProviderAnswer, type RemoteWork } from "./remoteWork.ts";

// Each connected machine's agent CLIs, their models and their plan limits, for a server with no CLIs of its own
// (docs/features/plan-limits.md): asked of the machines, kept per machine and part, and served from what is kept while
// it is as fresh as the machine's own cache of it. A machine that is offline or doesn't answer shows what it last said.

/** What a part holds when it was read. */
type PartValue<P extends ProviderReportPart> = Extract<NonNullable<MachineProviderReport[P]>, { ok: true }>["value"];

/** Between two reads a machine connecting doesn't start one: its link checks reach it every few seconds. */
const ON_CONNECT_EVERY_MS = 30 * 60_000;

export interface ReadOptions {
  /** One machine; every one the board is connected to when left out. */
  machineId?: string | undefined;
  parts: readonly ProviderReportPart[];
  /** Asks the machines whatever is kept: Rescan. */
  refresh?: boolean;
}

export interface MachineProvidersIntegration {
  /**
   * Each machine (or the one asked) with the parts asked for: read again where what is kept is older than the machine's
   * own cache of it, or `refresh`. One machine that doesn't answer never fails the others; it answers what it last said.
   * Throws NOT_FOUND for a machine that isn't connected to the board.
   */
  read(options: ReadOptions): Promise<MachineProvidersResponse>;
  /** A machine just connected: reads in the background what of it isn't fresh, at most once in half an hour. */
  connected(machineId: string): void;
  /** Where one provider's CLI is on a machine: kept, sent to it with the board's settings, and its CLIs read again. */
  setCliPath(machineId: string, provider: ProviderId, path: string | null): Promise<MachineProviders>;
  /** Every machine's providers as one status: for each, the first machine that has its CLI (`GET /api/providers`). */
  providers(refresh?: boolean): Promise<ProvidersStatus>;
  /** The models of every machine together, each marked with the machines that list it unless all of them do. */
  agentModels(refresh?: boolean): Promise<AgentModels>;
  /** For each enabled provider, the limits of the first machine that could read them. */
  providerLimits(refresh?: boolean): Promise<ProviderLimitsResponse>;
  /** The MCP servers set up in a provider's CLI on any machine; null when no machine can say. */
  userMcpServers(provider: AgentHarness): Promise<string[] | null>;
  /**
   * The settings Ask, answered by the machine named, or the first connected one: it runs its own headless Ask (its
   * CLIs, the Ask operation's model as the board's settings say). Never throws: a machine that can't is the answer.
   */
  askSettings(input: AskSettingsInput): Promise<AskSettingsResult>;
}

export function createMachineProviders(deps: {
  services: () => Services;
  remoteWork: Pick<RemoteWork, "providerReport" | "syncSettings" | "clisCurrent" | "taskless">;
  publish: (event: BoardEvent) => void;
  now?: () => number;
  log?: Logger;
}): MachineProvidersIntegration {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? console;
  const fleet = () => deps.services().fleet;
  /** Reads under way, by machine and what they ask: pages opening together share one. */
  const inFlight = new Map<string, Promise<MachineProviderAnswer>>();
  /** When each machine was last read because it connected. */
  const readOnConnect = new Map<string, number>();
  /**
   * Machines whose last read failed. They are asked again rather than served from what is kept, so a page refetched
   * after a Rescan that went unanswered doesn't show them as fine, and one that is back says so at its next read.
   */
  const missed = new Set<string>();
  /**
   * The providers switched on when each machine was last asked for each part (`machine|part`). A part asked for with
   * the providers on now is fresh for its window whatever it lists: a machine that can't list one (its settings didn't
   * take, or its limits are a demo's) isn't asked again at every read.
   */
  const askedWith = new Map<string, { enabled: string; clis: string }>();
  /** Asks numbered as they start, and per `machine|part` the number of the one whose answer is kept. */
  let asks = 0;
  const storedBy = new Map<string, number>();
  /**
   * What a part is read for: the providers switched on, and the CLI paths set for the machine, so one read from another
   * executable (its models, limits and MCP servers) is stale once the path changes.
   */
  const askedFor = (machineId: string) => ({
    enabled: limitProviders(deps.services().settings.get()).join(","),
    clis: JSON.stringify(fleet().cliPaths(machineId)),
  });

  const ask = (machineId: string, parts: ProviderReportPart[], refresh: boolean): Promise<MachineProviderAnswer> => {
    const enabled = askedFor(machineId);
    // By what it is read for too: a read for the CLI paths set before can't answer for the ones set now.
    const key = `${machineId}|${parts.join(",")}|${refresh ? 1 : 0}|${enabled.enabled}|${enabled.clis}`;
    const running = inFlight.get(key);
    if (running) return running;
    const asking = (async (): Promise<MachineProviderAnswer> => {
      const asked = ++asks;
      const failed = await sendSettings(machineId);
      // What it reads is what it runs by: unless it is known to have the CLI paths set now (one source of that, the
      // settings' sender), its answer may be other CLIs'. Refused, it isn't asked; not sure, what it answers isn't kept,
      // nor when they changed while it read.
      const uncertain = (): string | null =>
        deps.remoteWork.clisCurrent(machineId)
          ? null
          : (failed?.error ?? "its settings changed while it was read; ask again");
      const before = uncertain();
      if (before !== null && failed?.refused) return { kind: "unanswered", error: before };
      const answer = await deps.remoteWork.providerReport(machineId, { parts, refresh });
      const after = before ?? uncertain();
      if (after !== null && answer.kind === "answered") return { kind: "unanswered", error: after };
      if (answer.kind === "answered") {
        // Only the parts no later ask has stored: a read that answers after a Rescan asked since is older than it.
        const newer = parts.filter((part) => (storedBy.get(`${machineId}|${part}`) ?? 0) < asked);
        for (const part of newer) {
          askedWith.set(`${machineId}|${part}`, enabled);
          storedBy.set(`${machineId}|${part}`, asked);
        }
        const report = receivedNow(answer.report);
        fleet().storeReport(machineId, pick(report, newer));
        deps.publish({ type: "machineProviders.changed", machineId });
      }
      return answer;
    })().finally(() => inFlight.delete(key));
    inFlight.set(key, asking);
    return asking;
  };

  /**
   * The board's settings, before the machine is asked anything: it reads its limits and MCP servers, and runs the Ask,
   * for the providers and CLIs they set. Nothing is sent when it already has them, and a version that takes none (a 404)
   * answers by its own. Answers why when they didn't reach it or it refused them, and null once it has them.
   */
  const sendSettings = (machineId: string): Promise<{ error: string; refused: boolean } | null> =>
    deps.remoteWork.syncSettings(machineId).then(
      () => null,
      (error: unknown) => {
        log.warn(`[fleet] couldn't send a machine the board's settings before asking it: ${messageOf(error)}`);
        return { error: messageOf(error), refused: error instanceof SettingsRefusedError };
      },
    );

  /**
   * Each part stamped with when this server got it, not when the machine says it read it: freshness is judged by this
   * server's clock, so a machine whose clock is behind isn't asked again at every read (each answer refetching every
   * open page), and one whose clock is ahead isn't served past its window.
   */
  const receivedNow = (report: MachineProviderReport): MachineProviderReport => {
    const readAt = new Date(now()).toISOString();
    return Object.fromEntries(
      Object.entries(report).flatMap(([part, read]) => (read ? [[part, { ...read, readAt }]] : [])),
    ) as MachineProviderReport;
  };

  /**
   * Whether a part was read for the providers switched on now: asked for with them, or (kept from before this server
   * started) listing each of them. One switched on since it was read makes it stale, once.
   */
  const covers = (machineId: string, report: MachineProviderReport, part: ProviderReportPart): boolean => {
    const asked = askedWith.get(`${machineId}|${part}`);
    const current = askedFor(machineId);
    // Read from another CLI than the one set now.
    if (asked && asked.clis !== current.clis) return false;
    if (asked?.enabled === current.enabled) return true;
    const enabled = () => limitProviders(deps.services().settings.get());
    if (part === "limits" && report.limits?.ok) {
      const listed = new Set(report.limits.value.providers.map((p) => p.provider));
      return enabled().every((h) => listed.has(h));
    }
    if (part === "userMcp" && report.userMcp?.ok) {
      const listed = report.userMcp.value;
      return enabled().every((h) => h in listed);
    }
    return true;
  };

  const fresh = (machineId: string, report: MachineProviderReport, part: ProviderReportPart): boolean => {
    const at = report[part]?.readAt;
    return (
      at !== undefined && now() - Date.parse(at) < PROVIDER_REPORT_FRESH_MS[part] && covers(machineId, report, part)
    );
  };

  const pick = (report: MachineProviderReport, parts: readonly ProviderReportPart[]): MachineProviderReport =>
    Object.fromEntries(parts.flatMap((p) => (report[p] ? [[p, report[p]]] : []))) as MachineProviderReport;

  const entryOf = (
    machine: MachineRecord,
    parts: readonly ProviderReportPart[],
    state: MachineProviders["state"],
    error: string | null,
  ): MachineProviders => ({
    machine: { id: machine.id, instanceId: machine.instanceId, name: machine.name },
    state,
    error,
    lastSeenAt: machine.lastSeenAt,
    cliPaths: fleet().cliPaths(machine.id) ?? {},
    report: pick(fleet().report(machine.id), parts),
  });

  const readOne = async (
    machine: MachineRecord,
    parts: readonly ProviderReportPart[],
    refresh: boolean,
  ): Promise<MachineProviders> => {
    if (machine.disconnectedAt !== null) return entryOf(machine, parts, "offline", null);
    const stored = fleet().report(machine.id);
    const stale = refresh || missed.has(machine.id) ? [...parts] : parts.filter((p) => !fresh(machine.id, stored, p));
    if (stale.length === 0) return entryOf(machine, parts, "live", null);
    let answer: MachineProviderAnswer;
    try {
      answer = await ask(machine.id, stale, refresh);
    } catch (error) {
      // A report that can't be read, or a machine removed meanwhile: the others still answer.
      answer = { kind: "unanswered", error: messageOf(error) };
    }
    if (answer.kind === "answered") missed.delete(machine.id);
    else if (answer.kind !== "offline") missed.add(machine.id);
    switch (answer.kind) {
      case "answered":
        return entryOf(machine, parts, "live", null);
      case "offline":
        return entryOf(machine, parts, "offline", null);
      case "needsUpdate":
        return entryOf(machine, parts, "needsUpdate", answer.error);
      case "unanswered":
        return entryOf(machine, parts, "unanswered", answer.error);
    }
  };

  const machinesFor = (machineId: string | undefined): MachineRecord[] =>
    machineId
      ? [fleet().get(machineId)]
      : fleet()
          .list()
          .filter((m) => m.replacedAt === null);

  const read: MachineProvidersIntegration["read"] = async ({ machineId, parts, refresh = false }) => {
    const asked = ProviderReportPart.options.filter((p) => parts.includes(p));
    const machines = machinesFor(machineId);
    return { machines: await Promise.all(machines.map((m) => readOne(m, asked, refresh))) };
  };

  /** The value of one part on each machine that has it, newest machine order kept. */
  const valuesOf = async <P extends ProviderReportPart>(
    part: P,
    refresh: boolean,
  ): Promise<{ machine: MachineProviders["machine"]; value: PartValue<P> }[]> => {
    const { machines } = await read({ parts: [part], refresh });
    return machines.flatMap((m) => {
      const got: StoredReportPart | undefined = m.report[part];
      return got?.ok ? [{ machine: m.machine, value: got.value }] : [];
    });
  };

  return {
    read,

    connected(machineId) {
      const last = readOnConnect.get(machineId);
      if (last !== undefined && now() - last < ON_CONNECT_EVERY_MS) return;
      readOnConnect.set(machineId, now());
      // Not its limits: they start each CLI, so they wait until Stats asks.
      void read({ machineId, parts: PARTS_ON_CONNECT }).catch((error: unknown) => {
        log.warn(`[fleet] couldn't read the agents of a machine that connected: ${messageOf(error)}`);
      });
    },

    async setCliPath(machineId, provider, path) {
      fleet().setCliPath(machineId, provider, path);
      const machine = fleet().get(machineId);
      if (machine.disconnectedAt === null) {
        try {
          await deps.remoteWork.syncSettings(machineId);
        } catch (error) {
          // Kept here: it goes with the settings the next time the machine is reached.
          log.warn(`[fleet] ${machine.name}: couldn't send it the new CLI path: ${messageOf(error)}`);
          return entryOf(machine, ["providers"], "unanswered", messageOf(error));
        }
      }
      return readOne(machine, ["providers"], true);
    },

    async providers(refresh = false) {
      const answers = await valuesOf("providers", refresh);
      const byId = new Map<ProviderId, ProvidersStatus["providers"][number]>();
      for (const { value } of answers) {
        for (const status of value.providers) {
          const had = byId.get(status.id);
          // The first machine that has the CLI; before one does, the first that said anything of it.
          if (!had || (!had.cli?.found && status.cli?.found)) byId.set(status.id, status);
        }
      }
      return {
        mcpUrl: answers[0]?.value.mcpUrl ?? "",
        checkedAt:
          answers
            .map((a) => a.value.checkedAt)
            .sort()
            .at(-1) ?? new Date(now()).toISOString(),
        providers: [...byId.values()],
      };
    },

    async agentModels(refresh = false) {
      const answers = await valuesOf("models", refresh);
      return { harnesses: mergeModels(answers) };
    },

    async providerLimits(refresh = false) {
      const answers = await valuesOf("limits", refresh);
      const byProvider = new Map<AgentHarness, ProviderLimitsResponse["providers"][number]>();
      for (const { value } of answers) {
        for (const limits of value.providers) {
          const had = byProvider.get(limits.provider);
          if (!had || (had.status !== "ok" && limits.status === "ok")) byProvider.set(limits.provider, limits);
        }
      }
      return { providers: [...byProvider.values()], refreshAfter: null };
    },

    async userMcpServers(provider) {
      const answers = await valuesOf("userMcp", false);
      const lists = answers.flatMap(({ value }) => (value[provider] ? [value[provider]] : []));
      return lists.length === 0 ? null : [...new Set(lists.flat())].sort();
    },

    async askSettings({ machineId, ...question }) {
      const machine = machineId
        ? fleet().get(machineId)
        : fleet()
            .list()
            .find((m) => m.replacedAt === null && m.disconnectedAt === null);
      if (!machine) return { ok: false, error: "Ask runs on one of your machines, and none is connected." };
      if (machine.disconnectedAt !== null) return { ok: false, error: `${machine.name} isn't connected.` };
      // Its CLIs and the Ask's model as the board has them now, not as they were at the machine's last sync: never
      // run by the ones it had.
      const failed = await sendSettings(machine.id);
      if (!deps.remoteWork.clisCurrent(machine.id)) {
        return {
          ok: false,
          error: failed?.error ?? `${machine.name} may not have the board's settings yet; ask again`,
        };
      }
      try {
        const answer = await deps.remoteWork.taskless(
          machine.id,
          { scope: "machine" },
          ASK_SETTINGS_OPERATION,
          question,
        );
        return AskSettingsResult.parse(answer);
      } catch (error) {
        return { ok: false, error: `${machine.name}: ${messageOf(error)}` };
      }
    },
  };
}

/**
 * The model lists of several machines as one per harness: every model any of them lists, each marked with the machines
 * that list it when not all of those that scanned the harness do.
 */
export function mergeModels(
  answers: ReadonlyArray<{ machine: { id: string; name: string }; value: AgentModels }>,
): AgentModelsStatus[] {
  const byHarness = new Map<
    AgentHarness,
    { status: AgentModelsStatus; models: Map<string, { model: AgentModel; on: string[] }>; scanned: string[] }
  >();
  for (const { machine, value } of answers) {
    for (const status of value.harnesses) {
      let merged = byHarness.get(status.harness);
      if (!merged) {
        merged = { status: { ...status, models: [] }, models: new Map(), scanned: [] };
        byHarness.set(status.harness, merged);
      }
      if (status.models.length === 0) continue;
      merged.scanned.push(machine.name);
      // A machine that listed models makes the scan good, whatever another's said.
      if (merged.status.error !== null || merged.scanned.length === 1) {
        merged.status = { ...status, models: [], error: null };
      }
      if (status.scannedAt && (!merged.status.scannedAt || status.scannedAt > merged.status.scannedAt)) {
        merged.status.scannedAt = status.scannedAt;
      }
      for (const model of status.models) {
        const had = merged.models.get(model.value);
        if (had) had.on.push(machine.name);
        else merged.models.set(model.value, { model, on: [machine.name] });
      }
    }
  }
  return [...byHarness.values()].map(({ status, models, scanned }) => ({
    ...status,
    models: [...models.values()].map(({ model, on }) =>
      on.length < scanned.length ? { ...model, machines: on } : model,
    ),
  }));
}

import {
  BRAND,
  StopTaskBody,
  GiveUpBody,
  CleanTaskRequest,
  CodeStateRequest,
  type CleanedTask,
  CONNECTION_PATH,
  ChangesQuery,
  FLEET_CHANGES_PATH,
  FLEET_DESCRIPTOR_PATH,
  FLEET_TASKS_PATH,
  FLEET_FENCES_PATH,
  FenceFloors,
  MACHINE_PROTOCOL_VERSION,
  FLEET_SESSION_PATH,
  FLEET_LOG_PATH,
  FLEET_STATUS_PATH,
  FLEET_STORES_PATH,
  FLEET_UPDATE_PATH,
  FLEET_ATTACHMENTS_PATH,
  MACHINE_ATTACHMENT_FILENAME_HEADER,
  FLEET_JOBS_PATH,
  FLEET_SETTINGS_PATH,
  FLEET_TRANSCRIPT_PATH,
  FLEET_PROVIDERS_PATH,
  MachineProvidersRequest,
  limitProviders,
  type MachineProviderReport,
  type ProviderReportPart,
  type UserMcpServersReport,
  fleetLinkStatusPath,
  LinkStatusRequest,
  type LinkStatusReply,
  FLEET_T3_PATH,
  FLEET_T3_CONNECT_PATH,
  FLEET_SESSIONS_PATH,
  FLEET_DETACHED_SESSIONS_PATH,
  MAX_ATTACHMENT_BYTES,
  FLEET_SAIL_PATH,
  FLEET_PROJECTS_PATH,
  MachineSailConfig,
  MachineProjectsQuery,
  MachineProjectT3Query,
  AddMachineProjectT3Request,
  type MachineProjectT3,
  SetMachineCheckoutRequest,
  type MachineCheckout,
  FLEET_FOLDER_REMOTES_PATH,
  MachineFolderRemotesRequest,
  type MachineFolderRemotes,
  type MachineProjectsResponse,
  MachineJobQuery,
  MachineSettingsInput,
  MachineTranscriptRequest,
  keptOnMachine,
  notSharingSessions,
  type SessionsNotShared,
  UpdateMachineRequest,
  serverPlatformOf,
  localTimeZone,
  type ChangesResponse,
  type GaveUp,
  type StoppedWork,
  type MachineSailAck,
  type MachineCapability,
  type MachineDescriptor,
  type MachineSession,
  type MachineStatusInput,
  type OutwardStatus,
  RUNNER_HOLD_MS,
  RUNNER_HOLD_PATH,
  type RunnerHoldReply,
  MachineLogQuery,
  type MachineLog,
} from "@repo/contracts";
import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { AppContext } from "../../app.ts";
import { checkCheckout, checkoutRepository, shortenHome, suggestCheckouts } from "../../fleet/runner/projectFolders.ts";
import type { RunGit } from "../../integrations/backup/backup.ts";
import { NO_ANSWER, settlesBy } from "../../fleet/runner/folderReads.ts";
import { machinePairingOf } from "../guard.ts";
import { AppError } from "../../errors.ts";
import { latestLines } from "../../logging.ts";
import { elapsed, logInfo, mapWithConcurrency, messageOf } from "../../integrations/util.ts";
import { errorResponse, handle, idParam, noContent, parseBody, parseQuery } from "../respond.ts";

/**
 * A gap between the board's polls longer than this is said once, when it polls again: a board polls every few
 * seconds while it is up, and backs off to half a minute while it can't read the log.
 */
export const BOARD_POLL_GAP_MS = 2 * 60_000;

/** How long a status answer waits for the login checks, which start programs and may reach for the network. */
const STATUS_LOGINS_WAIT_MS = 4_000;

/** How many folders are asked for their repository at once: each that has one runs git. */
const FOLDERS_AT_ONCE = 4;

/** How long the folders of one request may take, their git included: short of the board's request timeout. */
const FOLDER_REMOTES_MS = 5_000;

/** What a runner says it can do. Exported for tests that play an older one. */
export const CAPABILITIES: MachineCapability[] = [
  "status",
  "update",
  "tasks",
  "runs",
  "t3",
  "sessions",
  "sail",
  "t3Connect",
  "launchTokens",
  "tasklessJobs",
  "releaseIfIdle",
  "prerequisiteFixes",
  "launchHandOver",
  "codeState",
  "t3Runs",
  "attachmentsBack",
  "reassign",
  "projectWork",
  "detachedSessions",
  "boards",
  "providerReports",
  "checklistProposals",
  "skills",
  "boardAccess",
  "activityReports",
  "baseMergeChecks",
  "imports",
  "fsBrowse",
  "projectIcons",
  "folderRemotes",
  "t3Catalog",
  "targetBranch",
  "logs",
  "commandClaims",
  "planningSessions",
];

/**
 * The machine API (docs/features/fleet.md#the-machine-api). Every server says who it is; the rest is a
 * runner's. The guard lets everything but the descriptor in only over the connection the runner opened (guard.ts), so
 * a route added here under `/fleet/` is behind it without doing anything.
 */
export function registerFleetApiRoutes(
  app: Hono,
  { services, integrations, config, instanceId, outward, runner }: AppContext,
): void {
  const { role } = config;
  const descriptor = (): MachineDescriptor => ({
    id: BRAND.id,
    instanceId,
    name: services.settings.get().machineName,
    version: BRAND.version,
    protocolVersion: MACHINE_PROTOCOL_VERSION,
    role,
    capabilities: role === "runner" ? [...CAPABILITIES, "checkouts", "t3Projects"] : [],
    paired: Boolean(outward?.board()),
    updatesWithApp: Boolean(config.insideCortex),
  });

  app.get(
    FLEET_DESCRIPTOR_PATH,
    handle((c) => c.json(descriptor())),
  );
  if (role !== "runner") return;
  if (outward) {
    app.get(
      CONNECTION_PATH,
      handle((c) => c.json(outward.status() satisfies OutwardStatus)),
    );
    app.put(
      RUNNER_HOLD_PATH,
      handle((c) => {
        outward.hold(RUNNER_HOLD_MS);
        const { work, agents } = integrations.runnerHost.machineInFlight();
        const { state } = integrations.runnerHost.updater.state();
        const updating = state !== "idle" && state !== "failed";
        return c.json({ work, agents, updating } satisfies RunnerHoldReply);
      }),
    );
    app.delete(
      RUNNER_HOLD_PATH,
      handle((c) => {
        outward.hold(null);
        return noContent(c);
      }),
    );
  }

  app.get(
    FLEET_SESSION_PATH,
    handle((c) => {
      const { tokenId, board, pairedAt } = machinePairingOf(c);
      return c.json({ tokenId, board, pairedAt, machine: descriptor() } satisfies MachineSession);
    }),
  );
  // The board letting go of the machine: it stops connecting to it.
  app.delete(
    FLEET_SESSION_PATH,
    handle((c) => {
      machinePairingOf(c);
      outward?.forget();
      return noContent(c);
    }),
  );

  const { logins, readiness, kind, updater, folders, folderLooks } = integrations.runnerHost;
  /**
   * The machine's own Share session history switch, read from its file at every ask so the owner's change applies at
   * once. A store with no runner around it is a test's: it has no file, so it is on, as a machine without one is.
   */
  const machineSharesSessions = (): boolean => runner?.sessionSharing.read() ?? true;
  /**
   * Each of the board's projects here with a repository, and the folder the user chose for it (ADR 0019). One that doesn't
   * answer in time is as it was last seen, and `ready` when it never was: `missing` would have the user choose it again.
   */
  const checkouts = async (): Promise<MachineCheckout[]> => {
    const chosen = () => services.workingCopies.checkouts();
    await folderLooks.look(chosen().flatMap(({ checkout }) => checkout ?? []));
    // Read again: one may have been chosen meanwhile.
    return chosen().map(({ boardId, title, checkout }) => ({
      projectId: boardId,
      title,
      path: checkout ? shortenHome(checkout, folders.home) : null,
      state: checkout === null ? "not-set-up" : folderLooks.last(checkout)?.state === "missing" ? "missing" : "ready",
    }));
  };
  // A board the server deleted: its store here goes too (ADR 0038).
  app.delete(
    `${FLEET_STORES_PATH}/:boardId`,
    handle(async (c) => {
      const why = (await runner?.dropStore(c.req.param("boardId") ?? "")) ?? null;
      if (why) throw new AppError("CONFLICT", why);
      return noContent(c);
    }),
  );
  // What the board shows of this machine, read every half minute while it is connected.
  app.get(
    FLEET_STATUS_PATH,
    handle(async (c) => {
      // Well inside the board's request timeout, all at once: a slow check answers with what was last known.
      const [found, ready, folderStates] = await Promise.all([
        logins.loginsWithin(STATUS_LOGINS_WAIT_MS),
        readiness.within(STATUS_LOGINS_WAIT_MS),
        checkouts(),
      ]);
      const { work, agents } = integrations.runnerHost.machineInFlight();
      return c.json({
        version: BRAND.version,
        platform: serverPlatformOf(process.platform, process.arch) ?? `${process.platform}-${process.arch}`,
        runsInFlight: work,
        agentsInFlight: agents,
        logins: found,
        update: updater.state(),
        selfUpdate: updater.available(),
        t3: integrations.runnerHost.interactive.t3Status(),
        // Never waits: each project's dry-run push is checked in the background.
        pushes: logins.pushes(),
        os: ready?.os ?? null,
        kind: kind.current(),
        readiness: ready?.items ?? null,
        sudo: ready?.sudo ?? null,
        timeZone: localTimeZone(),
        checkouts: folderStates,
        sharesSessions: machineSharesSessions(),
      } satisfies MachineStatusInput);
    }),
  );
  // Masked as it was written. A runner inside Cortex's process shares its log, which says `[runner]` on its lines.
  app.get(
    FLEET_LOG_PATH,
    handle((c) => c.json({ lines: latestLines(parseQuery(c, MachineLogQuery)) } satisfies MachineLog)),
  );
  // The board asking this runner to move to its version. A runner never updates by itself. The request and its
  // answer keep their shape across protocol versions (UpdateMachineRequest): a board on another one still sends it.
  app.post(
    FLEET_UPDATE_PATH,
    handle(async (c) => c.json(updater.request(await parseBody(c, UpdateMachineRequest)))),
  );

  // A task of the board's that runs here (docs/features/fleet.md#held-tasks): the board stops and takes back work on it,
  // each call carrying the task, and reads this runner's log of what its own Sail did.
  const { bridge } = integrations.runnerHost;
  const copies = services.workingCopies;
  copies.onAppended(() => bridge.wake());
  /** Per board it works for, when it last polled, so only its first poll after a gap is said. */
  const lastPolls = new Map<string, number>();

  // What a task Cortex runs here has of its code (Orchestrate's machine_status). It comes with the request: there is no
  // copy of it here (ADR 0042).
  app.post(
    `${FLEET_TASKS_PATH}/:id/code`,
    handle(async (c) => {
      const request = await parseBody(c, CodeStateRequest);
      if (request.carried.task.id !== idParam(c)) throw new AppError("VALIDATION", "The task isn't the one named");
      return c.json(await integrations.runnerHost.release.codeState(request));
    }),
  );
  // What this machine's agent CLIs are, the models they list and their plan limits, for the board's Settings and Stats
  // (docs/features/plan-limits.md). Each part is read on its own: one that fails says why, and the others still answer.
  app.post(
    FLEET_PROVIDERS_PATH,
    handle(async (c) => {
      const { parts, refresh } = await parseBody(c, MachineProvidersRequest);
      const readers: Record<ProviderReportPart, () => Promise<unknown>> = {
        providers: () => integrations.providers(refresh, "all"),
        models: () => integrations.agentModels(refresh),
        limits: () => integrations.providerLimits(refresh),
        userMcp: async () => {
          const harnesses = limitProviders(services.settings.get());
          const lists = await Promise.all(harnesses.map((h) => integrations.userMcpServers(h, refresh)));
          return Object.fromEntries(harnesses.map((h, i) => [h, lists[i] ?? null])) satisfies UserMcpServersReport;
        },
      };
      const report: Record<string, unknown> = {};
      await Promise.all(
        [...new Set(parts)].map(async (part) => {
          try {
            const value = await readers[part]();
            report[part] = { ok: true, value, readAt: new Date().toISOString() };
          } catch (error) {
            report[part] = { ok: false, error: messageOf(error), readAt: new Date().toISOString() };
          }
        }),
      );
      return c.json(report as MachineProviderReport);
    }),
  );
  // Ends what works on a task here (fleet.md#stopping-a-running-task). The task stays. It comes with the stop: there is
  // no copy of it here (ADR 0042).
  app.post(
    `${FLEET_TASKS_PATH}/:id/stop`,
    handle(async (c) => {
      const { carried, fence } = await parseBody(c, StopTaskBody);
      const reason = "it was stopped from the board";
      return c.json(
        (await integrations.runnerHost.stopper.stop(
          idParam(c),
          reason,
          carried.task.links,
          fence,
        )) satisfies StoppedWork,
      );
    }),
  );
  // What this machine refuses below, per task: a board whose counts went back catches up before it sends a start here.
  app.get(FLEET_FENCES_PATH, (c) => c.json({ fences: services.holds.floors() } satisfies FenceFloors));
  // The losses Cortex owes this machine, as its connection opens (ADR 0048): kept before the answer, which lets Cortex
  // answer start grants on the connection.
  app.post(
    FLEET_FENCES_PATH,
    handle(async (c) => {
      const { fences } = await parseBody(c, FenceFloors);
      for (const { taskId, below } of fences) services.holds.revoke(taskId, below);
      return noContent(c);
    }),
  );
  // The board telling this machine it lost a task (fleet.md#the-old-machine-gives-up).
  app.post(
    `${FLEET_TASKS_PATH}/:id/give-up`,
    handle(async (c) => {
      const { carried, fence, links } = await parseBody(c, GiveUpBody);
      return c.json((await integrations.runnerHost.release.giveUp(idParam(c), carried, fence, links)) satisfies GaveUp);
    }),
  );
  // Cortex done with a task here (ADR 0042): the worktrees made for it that hold nothing to lose go.
  app.post(
    `${FLEET_TASKS_PATH}/:id/clean`,
    handle(async (c) => {
      const request = await parseBody(c, CleanTaskRequest);
      if (request.carried.task.id !== idParam(c)) throw new AppError("VALIDATION", "The task isn't the one named");
      return c.json((await integrations.runnerHost.release.clean(request)) satisfies CleanedTask);
    }),
  );
  // The board's poll: what it hasn't applied yet. Held open while there is nothing.
  app.get(
    FLEET_CHANGES_PATH,
    handle(async (c) => {
      const query = parseQuery(c, ChangesQuery);
      const { tokenId, board } = machinePairingOf(c);
      const polledAt = Date.now();
      const lastPoll = lastPolls.get(tokenId);
      if (lastPoll === undefined) {
        logInfo(console, "fleet", `${board.name} is reading the log (from entry ${query.after})`);
      } else if (polledAt - lastPoll > BOARD_POLL_GAP_MS) {
        logInfo(
          console,
          "fleet",
          `${board.name} is back after ${elapsed(polledAt - lastPoll)} (from entry ${query.after})`,
        );
      }
      lastPolls.set(tokenId, polledAt);
      const read = (): ChangesResponse => ({
        ...copies.changes(query.after, query.epoch),
        sail: { revision: services.runnerSail.revision(), paused: services.sail.status().paused },
        settingsRevision: copies.settingsRevision(),
      });
      let changes = read();
      if (changes.entries.length === 0 && query.wait > 0) {
        await bridge.wait(query.wait);
        changes = read();
      }
      return c.json(changes);
    }),
  );
  // Work on a held task (docs/features/fleet.md#work-on-the-machine): the board starts a run, a command
  // or a script here and reads it until it ends.
  const { jobs, work } = integrations.runnerHost;
  app.post(
    FLEET_JOBS_PATH,
    // A task's job or a task-less one: the work checks which, and refuses one it can't read.
    // With the number of the connection it came over, which its start grants are asked on (ADR 0048).
    handle(async (c) =>
      c.json(
        await work.start(await parseBody(c, z.looseObject({ id: z.string().min(1), kind: z.string() })), {
          epoch: machinePairingOf(c).epoch ?? null,
        }),
      ),
    ),
  );
  app.get(
    `${FLEET_JOBS_PATH}/:id`,
    handle(async (c) => {
      const { after, wait } = parseQuery(c, MachineJobQuery);
      return c.json(await work.read(idParam(c), after, wait));
    }),
  );
  app.delete(
    `${FLEET_JOBS_PATH}/:id`,
    handle((c) => {
      // A task-less job still going is stopped; it is forgotten once the board has read how it ended.
      if (!jobs.cancel(idParam(c))) jobs.forget(idParam(c));
      return noContent(c);
    }),
  );
  // Each project's folder here (fleet.md#projects-on-a-machine, ADR 0019): what the board shows and sets.
  app.get(
    FLEET_PROJECTS_PATH,
    handle(async (c) => {
      const { remote } = parseQuery(c, MachineProjectsQuery);
      return c.json({
        projects: await checkouts(),
        suggestions: remote ? await suggestCheckouts(remote, folders) : [],
      } satisfies MachineProjectsResponse);
    }),
  );
  app.put(
    `${FLEET_PROJECTS_PATH}/:id`,
    handle(async (c) => {
      const { project, path, dryRun, machineName } = await parseBody(c, SetMachineCheckoutRequest);
      const named = machineName || services.settings.get().machineName;
      if (project.id !== idParam(c))
        throw new AppError("VALIDATION", "The project in the body isn't the one in the path");
      if (!project.remote)
        throw new AppError("VALIDATION", `${project.title} has no repository, so it needs no folder`);
      const { check, folder } = await checkCheckout(path, project.remote, { ...folders, machineName: () => named });
      if (dryRun) return c.json(check);
      if (!check.ok || folder === null) throw new AppError("VALIDATION", check.error ?? "That folder can't be used");
      await copies.setCheckout(project, folder, named);
      return c.json(check);
    }),
  );
  app.delete(
    `${FLEET_PROJECTS_PATH}/:id`,
    handle((c) => {
      // The board no longer has the project (moved to another board, or deleted): its folder stops being this
      // store's, so a call that names only the folder isn't taken for this board's too. Unknown here is nothing to forget.
      const machineName = c.req.query("machineName");
      copies.forgetProject(idParam(c), machineName);
      return noContent(c);
    }),
  );

  // The repository each folder of the board's folder projects has by now, for the board to know them by it.
  app.post(
    FLEET_FOLDER_REMOTES_PATH,
    handle(async (c) => {
      const asked = await parseBody(c, MachineFolderRemotesRequest);
      const remotes: MachineFolderRemotes["remotes"] = [];
      const deadline = Date.now() + FOLDER_REMOTES_MS;
      const stop = new AbortController();
      const runGit: RunGit = (args, cwd, env) => folders.runGit(args, cwd, env, stop.signal);
      await mapWithConcurrency(folderLooks.silentLast(asked.folders), FOLDERS_AT_ONCE, async (folder) => {
        try {
          const reading = checkoutRepository(folder, runGit, async (read) => {
            const found = await folderLooks.read(folder, read, deadline);
            if (found === NO_ANSWER) throw new Error(`${folder} didn't answer`);
            return found;
          });
          // Its git may be the one that waits: for a git folder or a config elsewhere, on a drive that doesn't answer.
          if (await settlesBy(reading, deadline)) remotes.push({ folder, repository: await reading });
        } catch {
          // Can't be told now (a drive that isn't mounted or doesn't answer, say): left out, so the board keeps what it knew.
        }
      });
      // Not waited for: git that is held by a drive may not end either.
      stop.abort(new Error("the folders' time is over"));
      return c.json({ remotes } satisfies MachineFolderRemotes);
    }),
  );

  // The checkout as a project in this machine's T3 Code (fleet.md#its-project-in-t3-code): its state, and
  // adding it when the user asks.
  const { t3Projects } = integrations.runnerHost;
  const namedAs = (machineName: string | undefined) => machineName || services.settings.get().machineName;
  app.get(
    `${FLEET_PROJECTS_PATH}/:id/t3`,
    handle(async (c) => {
      const { remote, machineName } = parseQuery(c, MachineProjectT3Query);
      return c.json(
        (await t3Projects.state({ id: idParam(c), remote }, namedAs(machineName))) satisfies MachineProjectT3,
      );
    }),
  );
  app.post(
    `${FLEET_PROJECTS_PATH}/:id/t3`,
    handle(async (c) => {
      const { project, machineName } = await parseBody(c, AddMachineProjectT3Request);
      if (project.id !== idParam(c))
        throw new AppError("VALIDATION", "The project in the body isn't the one in the path");
      return c.json((await t3Projects.add(project, namedAs(machineName))) satisfies MachineProjectT3);
    }),
  );

  // What of the board's Sail holds the runs it sends here: limits, Pause Sail, the approval gate
  // (fleet.md#sail-on-the-machine).
  app.put(
    FLEET_SAIL_PATH,
    handle(async (c) => {
      const sent = await parseBody(c, MachineSailConfig);
      const { revision } = services.runnerSail.apply(sent);
      logInfo(console, "sail", `took the board's Sail settings (revision ${revision}${sent.paused ? ", paused" : ""})`);
      return c.json({ revision } satisfies MachineSailAck);
    }),
  );
  // The board's settings this machine works by: which model reviews, how many rounds, whether a move opens one.
  app.put(
    FLEET_SETTINGS_PATH,
    handle(async (c) => {
      const { settings, revision, configuredProviders, cliPaths, shareSessions, passesOnYes } = await parseBody(
        c,
        MachineSettingsInput,
      );
      work.applySettings(settings, cliPaths);
      // As it was taken: one this board didn't send is left alone in the others.
      const threads = settings.agentT3Threads === undefined ? null : services.settings.get().agentT3Threads;
      readiness.setConfiguredProviders(configuredProviders);
      // Only this store's copy of Cortex's switch: the machine's own is a file its owner writes, which nothing sent here can.
      if (shareSessions !== undefined) copies.setSessionsShared(shareSessions);
      // What decides which tools are listed here is one for every board, so each store takes it: one whose board sends
      // nothing any more, as an archived one, must not keep a tool listed or left out.
      for (const store of runner?.stores() ?? [{ services }]) {
        if (passesOnYes !== undefined) store.services.workingCopies.setPassesOnYes(passesOnYes);
        if (threads !== null && store.services.settings.get().agentT3Threads !== threads) {
          store.services.settings.update({ agentT3Threads: threads });
        }
      }
      if (revision !== undefined) copies.setSettingsRevision(revision);
      logInfo(console, "fleet", `took the board's settings${revision === undefined ? "" : ` (revision ${revision})`}`);
      return noContent(c);
    }),
  );
  // A session that ran here, read where its files are. Found under the harness's own folder by its id, never by a
  // path the request names (fleet.md#sessions-usage-and-transcripts). Refused while either Share session history is off:
  // the machine's own, which only its owner sets and nothing Cortex sends changes (token counts still go in the activity
  // report: only transcripts are kept back), or this store's copy of Cortex's, kept across a restart so it refuses a
  // read that Cortex's own check missed.
  app.post(
    FLEET_TRANSCRIPT_PATH,
    handle(async (c) => {
      const { sessionId, cwd, offset } = await parseBody(c, MachineTranscriptRequest);
      const machineName = services.settings.get().machineName;
      if (!machineSharesSessions()) {
        const details: SessionsNotShared = { sessions: "kept-on-machine" };
        throw new AppError("CONFLICT", keptOnMachine(machineName), details);
      }
      if (!copies.sessionsShared()) {
        const details: SessionsNotShared = { sessions: "not-shared" };
        throw new AppError("CONFLICT", notSharingSessions(machineName), details);
      }
      return c.json(await integrations.readSessionTranscript({ sessionId, cwd }, offset));
    }),
  );
  // Cortex asking how the sessions and threads started here for its tasks are doing (ADR 0042), read only, as this
  // machine's own pollers read them.
  app.post(
    fleetLinkStatusPath,
    handle(async (c) => {
      const request = await parseBody(c, LinkStatusRequest);
      return c.json((await integrations.linkStatus(request)) satisfies LinkStatusReply);
    }),
  );
  // The board acting in this machine's T3 Code for a task held here; the body is checked by the handler.
  app.post(
    FLEET_T3_PATH,
    handle(async (c) => c.json((await integrations.runnerHost.interactive.t3(await c.req.json())) ?? null)),
  );
  // The board connecting this machine's own T3 Code. The pairing link or token is this machine's to keep, and the
  // answer never carries it.
  app.post(
    FLEET_T3_CONNECT_PATH,
    handle(async (c) => {
      c.header("cache-control", "no-store");
      return c.json(await integrations.runnerHost.interactive.connectT3(await c.req.json()));
    }),
  );
  // The folder and link of a CLI session this machine starts for Cortex, in a detached tmux session.
  app.post(
    FLEET_SESSIONS_PATH,
    handle(async (c) => c.json(await integrations.runnerHost.interactive.session(await c.req.json()))),
  );
  // A cloud board's launch dialog options here, and opening a session this machine started for it again.
  app.post(
    FLEET_DETACHED_SESSIONS_PATH,
    handle(async (c) => c.json(await integrations.runnerHost.interactive.detached(await c.req.json()))),
  );
  // One of a held task's pasted images, so the paths in the board's prompts resolve here. With no task, one pasted into a
  // launch for a Cortex task, which has no copy here (ADR 0042).
  app.put(
    `${FLEET_ATTACHMENTS_PATH}/:id`,
    bodyLimit({
      maxSize: MAX_ATTACHMENT_BYTES,
      onError: (c) => errorResponse(c, new AppError("VALIDATION", "The image is too large")),
    }),
    handle(async (c) => {
      const { taskId, filename } = parseQuery(
        c,
        z.object({ taskId: z.string().min(1).optional(), filename: z.string().max(200) }),
      );
      services.attachments.adopt({
        id: idParam(c),
        taskId: taskId ?? null,
        filename,
        mime: (c.req.header("content-type") ?? "").split(";")[0]!.trim().toLowerCase(),
        bytes: new Uint8Array(await c.req.arrayBuffer()),
      });
      return noContent(c);
    }),
  );
  // An image attached here to a task this machine holds, or gave back lately, for the board to copy back.
  app.get(
    `${FLEET_ATTACHMENTS_PATH}/:id`,
    handle((c) => {
      const { taskId } = parseQuery(c, z.object({ taskId: z.string().min(1) }));
      const image = services.attachments.readForBoard(idParam(c), taskId);
      return c.body(new Uint8Array(image.bytes), 200, {
        "content-type": image.mime,
        [MACHINE_ATTACHMENT_FILENAME_HEADER]: encodeURIComponent(image.filename),
      });
    }),
  );
}

import {
  BRAND,
  BridgeReply,
  CarriedTaskBody,
  CleanTaskRequest,
  CodeStateRequest,
  type CleanedTask,
  CONNECTION_PATH,
  ChangesQuery,
  HandOverRequest,
  HeldEditRequest,
  FLEET_CHANGES_PATH,
  FLEET_DESCRIPTOR_PATH,
  FLEET_EDITS_PATH,
  FLEET_REPLIES_PATH,
  FLEET_REFERENCES_PATH,
  ReferencesUpdate,
  ReleaseQuery,
  FLEET_TASKS_PATH,
  FLEET_PAIR_PATH,
  MACHINE_PROTOCOL_VERSION,
  FLEET_SESSION_PATH,
  FLEET_STATUS_PATH,
  FLEET_STORES_PATH,
  FLEET_UPDATE_PATH,
  FLEET_ATTACHMENTS_PATH,
  MACHINE_ATTACHMENT_FILENAME_HEADER,
  FLEET_JOBS_PATH,
  FLEET_SETTINGS_PATH,
  FLEET_TRANSCRIPT_PATH,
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
  FLEET_BOARDS_PATH,
  CreateBoardInput,
  DeleteBoardInput,
  UpdateBoardInput,
  type MachineBoardsReport,
  MachineSailConfig,
  MachineProjectsQuery,
  MachineProjectT3Query,
  AddMachineProjectT3Request,
  type MachineProjectT3,
  SetMachineCheckoutRequest,
  type MachineCheckout,
  type MachineProjectsResponse,
  type Project,
  MachineJobQuery,
  MachineSettingsInput,
  MachineTranscriptRequest,
  PairMachineInput,
  UpdateMachineRequest,
  serverPlatformOf,
  localTimeZone,
  taskLabel,
  type ChangesResponse,
  type CopiedProject,
  type GaveUp,
  type StoppedWork,
  type MachineSailAck,
  type MachineCapability,
  type MachineDescriptor,
  type MachineSession,
  type MachineStatusInput,
  type OutwardStatus,
  type PairMachineResult,
} from "@repo/contracts";
import { existsSync } from "node:fs";
import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { AppContext } from "../../app.ts";
import { boardsBeside } from "../../hostedRunner.ts";
import { CONNECTION_PAIRING_ID } from "../../integrations/fleet/outward.ts";
import { checkCheckout, shortenHome, suggestCheckouts } from "../../integrations/fleet/projectFolders.ts";
import { machinePairingOf, peerAddress } from "../guard.ts";
import { AppError } from "../../errors.ts";
import type { LocalBoards } from "../../runner/localBoards.ts";
import { elapsed, logInfo } from "../../integrations/util.ts";
import { errorResponse, handle, idParam, noContent, parseBody, parseQuery } from "../respond.ts";

/**
 * A gap between the board's polls longer than this is said once, when it polls again: a board polls every few
 * seconds while it is up, and backs off to half a minute while it can't read the log.
 */
export const BOARD_POLL_GAP_MS = 2 * 60_000;

/** How long a status answer waits for the login checks, which start programs and may reach for the network. */
const STATUS_LOGINS_WAIT_MS = 4_000;

/** What a runner says it can do. Exported for tests that play an older one. */
export const CAPABILITIES: MachineCapability[] = [
  "pairing",
  "status",
  "update",
  "tasks",
  "runs",
  "t3",
  "sessions",
  "sail",
  "t3Connect",
  "launchTokens",
  "taskSessions",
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
  "manageBoards",
  "goAhead",
];

/**
 * The machine API (docs/features/fleet.md#the-machine-api). Every server says who it is; the rest is a
 * runner's. The guard has already checked the token of everything but the descriptor and the pairing exchange, so a
 * route added here under `/fleet/` is behind it without doing anything.
 */
export function registerFleetApiRoutes(
  app: Hono,
  { services, integrations, config, instanceId, outward, runner }: AppContext,
): void {
  const role = config.role ?? "board";
  const hosted = Boolean(config.hostedBy);
  const descriptor = (): MachineDescriptor => ({
    id: BRAND.id,
    instanceId,
    name: services.settings.get().machineName,
    version: BRAND.version,
    protocolVersion: MACHINE_PROTOCOL_VERSION,
    role,
    // A board's own runner keeps cloning projects by itself (ADR 0019), so it never says `checkouts`.
    capabilities: role === "runner" ? (hosted ? CAPABILITIES : [...CAPABILITIES, "checkouts", "t3Projects"]) : [],
    paired: services.fleetAuth.paired() || Boolean(outward?.board()),
    updatesWithApp: Boolean(config.hostedBy || config.insideCortex),
  });

  app.get(
    FLEET_DESCRIPTOR_PATH,
    handle((c) => c.json(descriptor())),
  );
  if (role !== "runner") return;
  if (outward)
    app.get(
      CONNECTION_PATH,
      handle((c) => c.json(outward.status() satisfies OutwardStatus)),
    );

  app.post(
    FLEET_PAIR_PATH,
    handle(async (c) => {
      const input = await parseBody(c, PairMachineInput);
      // A runner a board hosts works for other boards: the one it runs inside has the tasks already.
      if (boardsBeside(config, integrations.runnerHost).includes(input.board.instanceId)) {
        throw new AppError("CONFLICT", "This is the board's own machine: its tasks already run here.");
      }
      const connected = outward?.board();
      if (connected && connected.instanceId !== input.board.instanceId) {
        throw new AppError(
          "CONFLICT",
          `This machine connects to another board (${connected.name}). End that on the machine first: ${BRAND.id}-server connect stop`,
        );
      }
      const { token, tokenId } = services.fleetAuth.pair(input, peerAddress(c));
      // The one response that carries a token; nothing may keep it.
      c.header("cache-control", "no-store");
      return c.json({ token, tokenId, instanceId } satisfies PairMachineResult);
    }),
  );
  app.get(
    FLEET_SESSION_PATH,
    handle((c) => {
      const { tokenId, board, pairedAt } = machinePairingOf(c);
      return c.json({ tokenId, board, pairedAt, machine: descriptor() } satisfies MachineSession);
    }),
  );
  // The board unpairing itself: its token stops working at once, or the machine stops connecting to it.
  app.delete(
    FLEET_SESSION_PATH,
    handle((c) => {
      const { tokenId } = machinePairingOf(c);
      if (tokenId === CONNECTION_PAIRING_ID) outward?.forget();
      else services.fleetAuth.revoke(tokenId);
      return noContent(c);
    }),
  );

  const { logins, readiness, updater, folders } = integrations.runnerHost;
  /** Each of the board's projects here with a repository, and the folder the user chose for it (ADR 0019). */
  const checkouts = (): MachineCheckout[] =>
    services.workingCopies.checkouts().map(({ boardId, title, checkout }) => ({
      projectId: boardId,
      title,
      path: checkout ? shortenHome(checkout, folders.home) : null,
      state: checkout === null ? "not-set-up" : existsSync(checkout) ? "ready" : "missing",
    }));
  // A board the server deleted: its store here goes too (ADR 0038).
  app.delete(
    `${FLEET_STORES_PATH}/:boardId`,
    handle((c) => {
      const why = runner?.dropStore(c.req.param("boardId") ?? "") ?? null;
      if (why) throw new AppError("CONFLICT", why);
      return noContent(c);
    }),
  );
  // The boards on this computer, which the server's owner manages from there (ADR 0038). Each change goes through
  // their own server's rules, and every answer is the boards as they are then.
  const localBoards = () => integrations.runnerHost.localBoards();
  const boardsReport = async (): Promise<MachineBoardsReport> => {
    const boards = await localBoards();
    return { boards: boards ? await boards.list() : null };
  };
  const changeBoards = async (what: string, change: (boards: LocalBoards) => Promise<void>) => {
    const boards = await localBoards();
    if (!boards) throw new AppError("CONFLICT", "No board server runs on this computer now: open the app there first.");
    await change(boards);
    logInfo(console, "fleet", `the server it works for ${what}`);
    return boardsReport();
  };
  app.get(
    FLEET_BOARDS_PATH,
    handle(async (c) => c.json(await boardsReport())),
  );
  app.post(
    FLEET_BOARDS_PATH,
    handle(async (c) => {
      const input = await parseBody(c, CreateBoardInput);
      return c.json(await changeBoards(`made the board ${input.name} here`, (boards) => boards.create(input)));
    }),
  );
  app.patch(
    `${FLEET_BOARDS_PATH}/:id`,
    handle(async (c) => {
      const input = await parseBody(c, UpdateBoardInput);
      const id = idParam(c);
      return c.json(await changeBoards(`changed the board ${id} here`, (boards) => boards.update(id, input)));
    }),
  );
  app.post(
    `${FLEET_BOARDS_PATH}/:id/archive`,
    handle(async (c) => {
      const id = idParam(c);
      return c.json(await changeBoards(`archived the board ${id} here`, (boards) => boards.archive(id)));
    }),
  );
  app.post(
    `${FLEET_BOARDS_PATH}/:id/restore`,
    handle(async (c) => {
      const id = idParam(c);
      return c.json(await changeBoards(`restored the board ${id} here`, (boards) => boards.restore(id)));
    }),
  );
  app.delete(
    `${FLEET_BOARDS_PATH}/:id`,
    handle(async (c) => {
      const { name } = await parseBody(c, DeleteBoardInput);
      const id = idParam(c);
      return c.json(await changeBoards(`deleted the board ${name} here`, (boards) => boards.delete(id, name)));
    }),
  );
  // What the board shows of this machine, read every half minute while it is connected.
  app.get(
    FLEET_STATUS_PATH,
    handle(async (c) => {
      // Well inside the board's request timeout, both at once: a slow check answers with what was last known.
      const [found, ready] = await Promise.all([
        logins.loginsWithin(STATUS_LOGINS_WAIT_MS),
        readiness.within(STATUS_LOGINS_WAIT_MS),
      ]);
      return c.json({
        version: BRAND.version,
        platform: serverPlatformOf(process.platform, process.arch) ?? `${process.platform}-${process.arch}`,
        runsInFlight: integrations.runnerHost.machineWorkInFlight(),
        logins: found,
        update: updater.state(),
        selfUpdate: updater.available(),
        t3: integrations.runnerHost.interactive.t3Status(),
        // Never waits: each project's dry-run push is checked in the background.
        pushes: logins.pushes(),
        os: ready?.os ?? null,
        readiness: ready?.items ?? null,
        sudo: ready?.sudo ?? null,
        timeZone: localTimeZone(),
        ...(hosted ? {} : { checkouts: checkouts() }),
      } satisfies MachineStatusInput);
    }),
  );
  // The board asking this runner to move to its version. A runner never updates by itself. The request and its
  // answer keep their shape across protocol versions (UpdateMachineRequest): a board on another one still sends it.
  app.post(
    FLEET_UPDATE_PATH,
    handle(async (c) => c.json(updater.request(await parseBody(c, UpdateMachineRequest)))),
  );

  // Held tasks (docs/features/fleet.md#held-tasks): the board hands a task over, reads what changed, sends
  // its own edits and takes the task back.
  const { bridge, checkouts: clones } = integrations.runnerHost;
  const copies = services.workingCopies;
  copies.onAppended(() => bridge.wake());
  /** Per paired board, when it last polled, so only its first poll after a gap is said. */
  const lastPolls = new Map<string, number>();

  /**
   * The runner's project for one the board hands a task of, as the user set it up here (ADR 0019). A project with no
   * repository needs no folder. A hosted runner still clones on its own, the first time.
   */
  const projectForHandOver = async (request: HandOverRequest): Promise<{ project: Project; known: boolean }> => {
    const known = copies.projectFor(request.project);
    const machine = request.machineName || services.settings.get().machineName;
    if (hosted)
      return {
        project: known ?? copies.adoptProject(request.project, await clones.ensure(request.project)),
        known: !!known,
      };
    if (!request.checkouts) {
      throw new AppError(
        "CONFLICT",
        `The board is older than ${machine}'s runner, which needs each project's folder chosen first; update the board`,
      );
    }
    // No repository: nothing to set up, but a folder on this machine the board keys it by, worked on in place.
    if (!request.project.remote) return { project: copies.folderProject(request.project), known: !!known };
    const checkout = copies.checkoutOf(request.project);
    if (!known || checkout === null) {
      throw new AppError(
        "CONFLICT",
        `${request.project.title} isn't set up on ${machine}: choose its folder there under Settings › Fleet › ${machine} › Projects`,
      );
    }
    if (!existsSync(checkout)) {
      throw new AppError(
        "CONFLICT",
        `${request.project.title}'s folder on ${machine}, ${shortenHome(checkout, folders.home)}, isn't there any more: set it up again under Settings › Fleet › ${machine} › Projects`,
      );
    }
    return { project: known, known: true };
  };

  app.post(
    FLEET_TASKS_PATH,
    handle(async (c) => {
      const request = await parseBody(c, HandOverRequest);
      const label = taskLabel(request.identity);
      const startedAt = Date.now();
      const { project, known } = await projectForHandOver(request);
      if (!known) {
        logInfo(
          console,
          "fleet",
          `handed ${label}: ${request.project.title} is new here, at ${project.workspaceRoot ?? "no folder (it has no repository)"} (${elapsed(Date.now() - startedAt)})`,
        );
      }
      const named = request.machineName || services.settings.get().machineName;
      // Before the task is taken: a branch that can't be made leaves it where it was.
      const branch = await integrations.runnerHost.takeOver.branch(request, project.workspaceRoot, named);
      const position = copies.accept(request, project);
      logInfo(
        console,
        "fleet",
        `holding ${label} of ${request.project.title} (${request.state.task.status}), in ${project.workspaceRoot ?? "no folder"}; log at ${position.head}`,
      );
      // A project new here gets the board's Sail switches for it now, and so does an epic: its own went with its row
      // when the last task of it left.
      if (!known || request.epicId) services.runnerSail.reapply();
      // Logged as what happened here since, so the board gets it with the next read. Not waited for: the board moves
      // the hold once it has this answer, and opening a pull request takes a while.
      if (branch) void integrations.runnerHost.takeOver.taken(request, branch);
      return c.json(position);
    }),
  );
  // The tasks held ones point at, as the board has them now (a blocker finished there), and each held one's epic.
  app.put(
    FLEET_REFERENCES_PATH,
    handle(async (c) => {
      // A task is in another epic: that epic's own Sail switches, as at a hand-over.
      if (copies.refreshReferences(await parseBody(c, ReferencesUpdate))) services.runnerSail.reapply();
      return noContent(c);
    }),
  );
  // What a held task has that origin doesn't, read by the board before it moves the task to another machine (#234).
  app.get(
    `${FLEET_TASKS_PATH}/:id/code`,
    handle(async (c) => c.json(await integrations.runnerHost.release.codeState(idParam(c)))),
  );
  // Cortex asking for a task it runs here, which comes with the request (ADR 0042): there is no copy of it.
  app.post(
    `${FLEET_TASKS_PATH}/:id/code`,
    handle(async (c) => {
      const request = await parseBody(c, CodeStateRequest);
      if (request.carried.task.id !== idParam(c)) throw new AppError("VALIDATION", "The task isn't the one named");
      return c.json(await integrations.runnerHost.release.codeState(request.carried.task.id, request));
    }),
  );
  // Ends what works on a held task here (fleet.md#stopping-a-running-task). The task stays.
  app.post(
    `${FLEET_TASKS_PATH}/:id/stop`,
    handle(async (c) => {
      const id = idParam(c);
      // A task Cortex runs here comes with the stop (ADR 0042): there is no copy of it.
      const { carried } = await parseBody(c, CarriedTaskBody);
      if (!carried && copies.role(id) !== "held")
        throw new AppError("NOT_FOUND", "This machine doesn't hold that task");
      const reason = "it was stopped from the board";
      return c.json(
        (await integrations.runnerHost.stopper.stop(id, reason, carried?.task.links)) satisfies StoppedWork,
      );
    }),
  );
  // The board telling this machine it lost a task (fleet.md#the-old-machine-gives-up), and taking that back.
  app.post(
    `${FLEET_TASKS_PATH}/:id/give-up`,
    handle(async (c) => {
      const { carried } = await parseBody(c, CarriedTaskBody);
      return c.json((await integrations.runnerHost.release.giveUp(idParam(c), carried)) satisfies GaveUp);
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
  app.delete(
    `${FLEET_TASKS_PATH}/:id/give-up`,
    handle((c) => {
      integrations.runnerHost.release.keep(idParam(c));
      return noContent(c);
    }),
  );
  app.delete(
    `${FLEET_TASKS_PATH}/:id`,
    handle(async (c) => {
      const id = idParam(c);
      let label = id;
      try {
        label = taskLabel(services.tasks.summary(id));
      } catch {
        // Not here (given back already): its id says which.
      }
      const position = await integrations.runnerHost.release.release(id, parseQuery(c, ReleaseQuery));
      logInfo(console, "fleet", `gave ${label} back to the board; log at ${position.head}`);
      return c.json(position);
    }),
  );
  // The board's poll: what it hasn't applied yet, and what this runner asks of it. Held open while there is neither.
  app.get(
    FLEET_CHANGES_PATH,
    handle(async (c) => {
      const query = parseQuery(c, ChangesQuery);
      if (query.prefix !== undefined) copies.setNumbering(query.prefix, query.counter ?? 0);
      bridge.touch();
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
        requests: bridge.take(),
        sail: { revision: services.runnerSail.revision(), paused: services.sail.status().paused },
        settingsRevision: copies.settingsRevision(),
      });
      let changes = read();
      if (changes.entries.length === 0 && changes.requests.length === 0 && query.wait > 0) {
        await bridge.wait(query.wait);
        changes = read();
        bridge.touch();
      }
      return c.json(changes);
    }),
  );
  app.post(
    FLEET_EDITS_PATH,
    handle(async (c) => {
      // An edit this version can't read (a newer board's) still gets a verdict, with the task's state logged: an
      // error here would leave the board showing an edit the task never took.
      const raw = await parseBody(c, z.looseObject({ id: z.string().min(1), taskId: z.string().min(1) }));
      const edit = HeldEditRequest.safeParse(raw);
      return c.json(
        edit.success
          ? copies.applyEdit(edit.data)
          : copies.refuseEdit(raw.id, raw.taskId, "This machine's version can't apply that edit; update it"),
      );
    }),
  );
  // Work on a held task (docs/features/fleet.md#work-on-the-machine): the board starts a run, a command
  // or a script here and reads it until it ends.
  const { jobs, work } = integrations.runnerHost;
  app.post(
    FLEET_JOBS_PATH,
    // A task's job or a task-less one: the work checks which, and refuses one it can't read.
    handle(async (c) =>
      c.json(work.start(await parseBody(c, z.looseObject({ id: z.string().min(1), kind: z.string() })))),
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
  const refuseHosted = () => {
    if (hosted) {
      throw new AppError(
        "CONFLICT",
        "This machine is part of a board's own install, which keeps its own clones of projects",
      );
    }
  };
  app.get(
    FLEET_PROJECTS_PATH,
    handle(async (c) => {
      refuseHosted();
      const { remote } = parseQuery(c, MachineProjectsQuery);
      return c.json({
        projects: checkouts(),
        suggestions: remote ? await suggestCheckouts(remote, folders) : [],
      } satisfies MachineProjectsResponse);
    }),
  );
  app.put(
    `${FLEET_PROJECTS_PATH}/:id`,
    handle(async (c) => {
      refuseHosted();
      const { project, path, dryRun, machineName } = await parseBody(c, SetMachineCheckoutRequest);
      const named = machineName || services.settings.get().machineName;
      if (project.id !== idParam(c))
        throw new AppError("VALIDATION", "The project in the body isn't the one in the path");
      if (!project.remote)
        throw new AppError("VALIDATION", `${project.title} has no repository, so it needs no folder`);
      const { check, folder } = await checkCheckout(path, project.remote, { ...folders, machineName: () => named });
      if (dryRun) return c.json(check);
      if (!check.ok || folder === null) throw new AppError("VALIDATION", check.error ?? "That folder can't be used");
      copies.setCheckout(project, folder, named);
      // A project new here, or newly the board's, gets the board's Sail switches for it now.
      services.runnerSail.reapply();
      return c.json(check);
    }),
  );
  app.delete(
    `${FLEET_PROJECTS_PATH}/:id`,
    handle((c) => {
      // The board no longer has the project (moved to another board, or deleted): its folder stops being this
      // store's, so a call that names only the folder isn't taken for this board's too. A board's own runner forgets
      // one as well. Unknown here is nothing to forget.
      const machineName = c.req.query("machineName");
      if (copies.forgetProject(idParam(c), machineName)) services.runnerSail.reapply();
      return noContent(c);
    }),
  );

  // The checkout as a project in this machine's T3 Code (fleet.md#its-project-in-t3-code): its state, and
  // adding it when the user asks.
  const { t3Projects } = integrations.runnerHost;
  const namedAs = (machineName: string | undefined) => machineName || services.settings.get().machineName;
  app.get(
    `${FLEET_PROJECTS_PATH}/:id/t3`,
    handle(async (c) => {
      refuseHosted();
      const { remote, machineName } = parseQuery(c, MachineProjectT3Query);
      return c.json(
        (await t3Projects.state({ id: idParam(c), remote }, namedAs(machineName))) satisfies MachineProjectT3,
      );
    }),
  );
  app.post(
    `${FLEET_PROJECTS_PATH}/:id/t3`,
    handle(async (c) => {
      refuseHosted();
      const { project, machineName } = await parseBody(c, AddMachineProjectT3Request);
      if (project.id !== idParam(c))
        throw new AppError("VALIDATION", "The project in the body isn't the one in the path");
      return c.json((await t3Projects.add(project, namedAs(machineName))) satisfies MachineProjectT3);
    }),
  );

  // The board's Sail, which this machine runs over the tasks it holds (fleet.md#sail-on-the-machine).
  const cloning = new Set<string>();
  /** Clones a project a pinned automation runs in, in the background, then gives it its switches. */
  const adoptForSail = async (project: CopiedProject): Promise<void> => {
    if (cloning.has(project.id)) return;
    cloning.add(project.id);
    try {
      // A normal runner has the project once the user sets it up here; until then its automations wait for that.
      if (!copies.projectFor(project)) {
        // Nothing to check out: it works in a folder of its own, or in the one the board keys it by here.
        if (!hosted && project.remote !== null) return;
        if (project.remote === null) copies.folderProject(project);
        else copies.adoptProject(project, await clones.ensure(project));
        const folder = copies.projectFor(project)?.workspaceRoot ?? null;
        logInfo(console, "fleet", `${project.title}, pinned to an automation, is at ${folder ?? "no folder"}`);
      }
      services.runnerSail.reapply();
    } catch (error) {
      console.warn(`[fleet] couldn't clone ${project.title} for a pinned automation: ${String(error)}`);
    } finally {
      cloning.delete(project.id);
    }
  };
  app.put(
    FLEET_SAIL_PATH,
    handle(async (c) => {
      const sent = await parseBody(c, MachineSailConfig);
      const { revision, missing } = services.runnerSail.apply(sent);
      logInfo(
        console,
        "sail",
        `took the board's Sail settings (revision ${revision}${sent.paused ? ", paused" : ""}${missing.length > 0 ? `, cloning ${missing.length} pinned project${missing.length === 1 ? "" : "s"}` : ""})`,
      );
      for (const project of missing) void adoptForSail(project);
      return c.json({ revision } satisfies MachineSailAck);
    }),
  );
  // The board's settings this machine works by: which model reviews, how many rounds, whether a move opens one.
  app.put(
    FLEET_SETTINGS_PATH,
    handle(async (c) => {
      const { settings, revision, configuredProviders } = await parseBody(c, MachineSettingsInput);
      work.applySettings(settings);
      readiness.setConfiguredProviders(configuredProviders);
      if (revision !== undefined) copies.setSettingsRevision(revision);
      logInfo(console, "fleet", `took the board's settings${revision === undefined ? "" : ` (revision ${revision})`}`);
      return noContent(c);
    }),
  );
  // A session that ran here, read where its files are. Found under the harness's own folder by its id, never by a
  // path the request names.
  app.post(
    FLEET_TRANSCRIPT_PATH,
    handle(async (c) => {
      const { sessionId, cwd, offset } = await parseBody(c, MachineTranscriptRequest);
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
  // The folder and link of a CLI session the board opens here over SSH, or that this machine starts for a cloud board.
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
  app.post(
    FLEET_REPLIES_PATH,
    handle(async (c) => {
      bridge.reply(await parseBody(c, BridgeReply));
      return noContent(c);
    }),
  );
}

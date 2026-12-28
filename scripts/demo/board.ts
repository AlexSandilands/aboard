/// <reference lib="dom" />
/** The example board the take is made of: the showcase seed, rearranged over REST, and what the page is told besides. */
import { hostname } from "node:os";
import type {
  AgentHarness,
  BoardEvent,
  BoardSnapshot,
  FleetResponse,
  Machine,
  MachineProjectsView,
  MachineProjectView,
  SailActiveRun,
  SailScopeEntry,
  SessionLaunchOptions,
  SetupGuide,
  SetupStatus,
  StartSessionResult,
  TaskLink,
  TaskSummary,
} from "../../packages/contracts/src/index.ts";
import { agentSessionUrl, SetupItem } from "../../packages/contracts/src/index.ts";
import type { Page, Route } from "playwright";
import { FEW, fleetOf, type Sketch } from "./fleet.ts";

type Call = <T = unknown>(method: string, path: string, body?: unknown) => Promise<T>;

/** REST straight to the sandbox's server, which takes a caller on this computer as the owner. */
export function api(serverPort: number): Call {
  return async <T>(method: string, path: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${serverPort}${path}`, {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
    return (res.status === 204 ? undefined : await res.json()) as T;
  };
}

const steps = (...titles: string[]) => ({ phases: [{ title: "Work", steps: titles.map((title) => ({ title })) }] });

/** What the seed leaves out for a film: work in every lane, and no lane so tall that it hides the others. */
const MORE = [
  {
    project: "payments-api",
    title: "Payouts in local currency",
    status: "planned",
    labels: ["backend"],
    plan: steps("Read the bank's currency", "Convert at payout time", "Show the rate used"),
  },
  {
    project: "docs-site",
    title: "Rewrite the quickstart",
    status: "in_progress",
    labels: ["docs"],
    plan: steps("Cut it to five steps", "Test on a clean machine", "New screenshots"),
  },
  {
    project: "docs-site",
    title: "Fix broken anchors",
    status: "review",
    labels: ["bug"],
    plan: steps("Find them", "Redirect the old ones"),
  },
] as const;
const LESS = [
  "Sitemap for SEO",
  "Support Internet Explorer",
  "Lazy-load product reviews",
  "Fraud checks on card payments",
];
/** The lanes from the top, and the made-up machine each runs on, by its place in `FEW`. */
const LANES = ["storefront", "payments-api", "mobile-app", "docs-site"];
const RUNS_ON = [1, 2, 0, 3];

export interface Board {
  call: Call;
  /** This computer, as it joined the sandbox. */
  machine: Machine;
  projectIds: Record<string, string>;
  /** When the example was ready: whatever changed later, the film changed. */
  readyAt: string;
  /** What only the page knows of a task, by its id. */
  told: Map<string, Partial<TaskSummary>>;
  task(title: string): TaskSummary;
  stepsOf(title: string): Promise<{ id: string; title: string; status: string }[]>;
}

export async function setUpBoard(call: Call): Promise<Board> {
  let board = await call<BoardSnapshot>("GET", "/api/board");
  const project = (title: string) => board.projects.find((p) => p.title === title)!.id;
  for (const title of LESS) {
    const task = board.tasks.find((t) => t.title === title);
    if (task) await call("DELETE", `/api/tasks/${task.id}`);
  }
  for (const { project: lane, status, ...task } of MORE) {
    // A task starts in Backlog or Planned, like any other.
    const made = await call<{ id: string }>("POST", "/api/tasks", {
      projectId: project(lane),
      status: "planned",
      ...task,
    });
    if (status !== "planned") await call("POST", `/api/tasks/${made.id}/move`, { status });
  }
  board = await call<BoardSnapshot>("GET", "/api/board");
  const task = (title: string) => {
    const found = board.tasks.find((t) => t.title === title);
    if (!found) throw new Error(`no task "${title}" on the example board`);
    return found;
  };
  // Long enough that the film can tick some of it off and still leave its agent at work.
  const { phases } = await call<{ phases: { id: string; steps: { id: string }[] }[] }>(
    "GET",
    `/api/tasks/${task("Push notifications when an order ships").id}`,
  );
  const more = ["Let people mute them", "Test on a real phone"].map((title) => ({ title }));
  await call("POST", `/api/phases/${phases[0]!.id}/steps`, { steps: more });
  // The last step of the task the film opens: its agents are at it, while the others are ticked off.
  const opened = await call<{ phases: { id: string }[] }>("GET", `/api/tasks/${task("Inline payment form").id}`);
  await call("POST", `/api/phases/${opened.phases.at(-1)!.id}/steps`, { steps: [{ title: "Review and test" }] });
  const { machines } = await call<FleetResponse>("GET", "/api/fleet");
  return {
    call,
    machine: machines[0]!,
    readyAt: new Date().toISOString(),
    told: new Map(),
    projectIds: Object.fromEntries(board.projects.map((p) => [p.title, p.id])),
    task,
    async stepsOf(title) {
      const detail = await call<{ phases: { steps: { id: string; title: string; status: string }[] }[] }>(
        "GET",
        `/api/tasks/${task(title).id}`,
      );
      return detail.phases.flatMap((p) => p.steps);
    },
  };
}

declare global {
  interface Window {
    demoStreams?: EventSource[];
  }
}

const SHOWN_ON = new Set(["start_planned", "review_prs", "fix_prs"]);
/** Ages for the cards, which are all a few seconds old. */
const AGES_MIN = [3, 48, 130, 11, 300, 26, 1500, 74, 7, 560];

/** Machines the fleet has, which the film can change on the way. */
export interface Fleet {
  machines: readonly Sketch[];
}

/**
 * What only the page is told: Sail is on (on the server it stays off, so that no agent can start), the cards are of
 * different ages, and the machine is a made-up one, as this computer joins under its own name.
 */
export async function dressPage(
  page: Page,
  { machine: real, projectIds, readyAt, told }: Board,
  fleet: Fleet = { machines: FEW },
): Promise<void> {
  const workstation = FEW.findIndex((m) => m.name === "Workstation");
  /** This computer, wherever it is named: by its id, its letter and its name. */
  const renames: [string, string][] = [
    [JSON.stringify(real.id), JSON.stringify(`demo-${workstation}`)],
    [`"prefix":${JSON.stringify(real.prefix)}`, `"prefix":"W"`],
    [`"numberPrefix":${JSON.stringify(real.prefix)}`, `"numberPrefix":"W"`],
    [real.name, "Workstation"],
    [hostname(), "Workstation"],
  ];
  const renamed = (json: string) => renames.reduce((text, [from, to]) => text.replaceAll(from, to), json);

  // The first page to open offers its time zone, and shows a notice over the board once the server takes it.
  await page.route("**/api/settings/time-zone", (route) => route.abort());
  await page.route("**/api/settings", async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const settings = JSON.parse(renamed(await (await route.fetch()).text())) as Record<string, unknown>;
    // What this sandbox has not set up would show as dots, and as a button in the top bar.
    const setupGuide: SetupGuide = {
      path: "me",
      quiet: Object.fromEntries(SetupItem.options.map((item) => [item, true])),
      buttonDismissed: true,
      opened: true,
    };
    await route.fulfill({ json: { ...settings, timeZone: "UTC", setupGuide } });
  });
  await page.route("**/api/setup", (route) =>
    route.fulfill({ json: Object.fromEntries(SetupItem.options.map((item) => [item, "done"])) as SetupStatus }),
  );
  await page.route("**/api/fleet", async (route) => {
    await route.fulfill({ json: fleetOf(fleet.machines, (await (await route.fetch()).json()) as FleetResponse) });
  });
  // Every machine has every project's folder, and an agent that is signed in.
  await page.route("**/api/fleet/demo-*/projects", async (route) => {
    const projects = LANES.map((title): MachineProjectView => ({
      projectId: projectIds[title]!,
      title,
      remote: `github.com/acme/${title}`,
      state: "ready",
      path: `~/code/${title}`,
      cloneUrls: [],
      clone: null,
    }));
    await route.fulfill({ json: { blocked: null, projects } satisfies MachineProjectsView });
  });
  await page.route("**/api/sail/projects/*", async (route) => {
    const entries = (await (await route.fetch()).json()) as SailScopeEntry[];
    await route.fulfill({ json: entries.map((e) => (SHOWN_ON.has(e.automation) ? { ...e, enabled: true } : e)) });
  });
  await page.route("**/api/board", async (route) => {
    const board = JSON.parse(renamed(await (await route.fetch()).text())) as BoardSnapshot;
    const tasks = board.tasks.map((t) => {
      const at = new Date(Date.now() - AGES_MIN[t.number % AGES_MIN.length]! * 60_000).toISOString();
      const aged = t.updatedAt < readyAt ? { updatedAt: at, statusChangedAt: at } : {};
      return { ...t, ...aged, ...told.get(t.id) };
    });
    const projects = board.projects
      .map((p) => {
        const lane = LANES.indexOf(p.title);
        return lane < 0 ? p : { ...p, runOn: `demo-${RUNS_ON[lane]}`, position: `a${lane}` };
      })
      .toSorted((a, b) => (a.position < b.position ? -1 : 1));
    await route.fulfill({ json: { ...board, projects, tasks } });
  });
  // An open task is read on its own.
  await page.route(/\/api\/tasks\/[^/?]+$/, async (route) => {
    const known = told.get(new URL(route.request().url()).pathname.split("/").at(-1)!);
    if (!known || route.request().method() !== "GET") return route.fallback();
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...((await response.json()) as TaskSummary), ...known } });
  });
  // Renamed in the page, as it reads them: a request sent again from here is no longer the owner's page asking, and the
  // server rightly answers that with less.
  await page.addInitScript((swaps) => {
    const rename = (text: string) => swaps.reduce((t, [from, to]) => t.replaceAll(from, to), text);
    const ask = window.fetch.bind(window);
    window.fetch = async (...args) => {
      const response = await ask(...args);
      if (!response.headers.get("content-type")?.includes("json")) return response;
      const { status, statusText, headers } = response;
      return new Response(rename(await response.text()), { status, statusText, headers });
    };
    const streams: EventSource[] = [];
    window.demoStreams = streams;
    window.EventSource = class extends EventSource {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init);
        streams.push(this);
        // Heard before the app's own listener, which gets it renamed instead.
        this.addEventListener("message", (event) => {
          const data = rename(event.data as string);
          if (data === event.data) return;
          event.stopImmediatePropagation();
          this.dispatchEvent(new MessageEvent("message", { data }));
        });
      }
    };
  }, renames);
}

/** Tells the page something, as the server would. */
export async function tell(page: Page, event: BoardEvent): Promise<void> {
  await page.evaluate((data) => {
    window.demoStreams!.at(-1)!.dispatchEvent(new MessageEvent("message", { data }));
  }, JSON.stringify(event));
}

/** Tells the page that Sail is at work on these tasks, and on nothing else. */
export async function showSail(
  page: Page,
  automation: "start_planned" | "fix_prs",
  tasks: readonly TaskSummary[],
): Promise<void> {
  const at = new Date().toISOString();
  const active = tasks.map((t): SailActiveRun => ({
    id: `demo-${t.id}`,
    automation,
    taskId: t.id,
    projectId: t.projectId,
    status: "running",
    summary: automation === "fix_prs" ? "fix the failing checks" : `start ${t.title}`,
    createdAt: at,
    startedAt: at,
    runner: "headless",
    machine: null,
    checksOnly: false,
    epicId: t.parent?.id ?? null,
  }));
  await tell(page, { type: "sail.changed", sail: { paused: false, active } });
}

/** An agent's session on one of the machines, by its place in `FEW`, as the task's link to it. */
function sessionOn(
  place: number,
  taskId: string,
  { harness, label = null, n = 0 }: { harness: AgentHarness; label?: string | null; n?: number },
): Extract<TaskLink, { kind: "agent_session" }> {
  const at = new Date().toISOString();
  const ref = {
    harness,
    sessionId: `3f0c1d52-8a4e-4b7b-9c55-0d6f2a7e9b1${n}`,
    cwd: "/srv/storefront",
    machine: { id: `demo-${place}`, name: FEW[place]!.name },
  };
  return {
    id: `demo-session-${n}`,
    taskId,
    kind: "agent_session",
    url: agentSessionUrl(ref),
    label,
    syncedAt: at,
    createdAt: at,
    ref,
    snapshot: { status: "busy", inApp: false },
  };
}

/** Has several agents work on a task, on all of the machines. Before the page opens, as it is only told then. */
export function giveAgents({ told }: Board, taskId: string): void {
  const agents = [
    { place: 1, harness: "claude-code", label: "Payment form" },
    { place: 3, harness: "codex", label: "3-D Secure review" },
    { place: 2, harness: "claude-code", label: "Browser tests" },
    { place: 0, harness: "antigravity", label: "Safari check" },
    { place: 3, harness: "claude-code", label: "Declined cards" },
  ] as const;
  told.set(taskId, {
    links: agents.map(({ place, ...agent }, i) => sessionOn(place, taskId, { ...agent, n: i + 1 })),
  });
}

/** The agents at work on a task are done with it. The page shows it once it is reminded. */
export function endAgents({ told }: Board, taskId: string): void {
  const links = told.get(taskId)?.links ?? [];
  told.set(taskId, {
    ...told.get(taskId),
    links: links.map((l) =>
      l.kind === "agent_session" && l.snapshot ? { ...l, snapshot: { ...l.snapshot, status: "not_running" } } : l,
    ),
  });
}

/** Tells the page something about a task that the server doesn't know, and will not have it forget. */
async function tellOfTask(
  page: Page,
  { call, told }: Board,
  taskId: string,
  change: (task: TaskSummary) => Partial<TaskSummary>,
): Promise<TaskSummary> {
  const task = (await call<BoardSnapshot>("GET", "/api/board")).tasks.find((t) => t.id === taskId)!;
  told.set(taskId, { ...told.get(taskId), ...change(task) });
  const now = { ...task, ...told.get(taskId) };
  await tell(page, { type: "task.upserted", task: now });
  return now;
}

/** Has the page show again what it is told of a task, after a change on the server, which knows nothing of that. */
export const remind = (page: Page, board: Board, taskId: string) => tellOfTask(page, board, taskId, () => ({}));

/** Shows the pull request's checks in another state, as the server would once it has read them from GitHub. */
export const showChecks = (page: Page, board: Board, taskId: string, checks: "pending" | "passing") =>
  tellOfTask(page, board, taskId, ({ links }) => ({
    attention: [],
    links: links.map((l) => (l.kind === "pr" && l.snapshot ? { ...l, snapshot: { ...l.snapshot, checks } } : l)),
  }));

/** Has the page answer for the machines' agents: any of them can start a session, and none really does. */
export async function fakeSessions(page: Page, board: Board): Promise<void> {
  const taskOf = (route: Route) => new URL(route.request().url()).pathname.split("/").at(-2)!;
  await page.route("**/api/tasks/*/run-on", async (route) => {
    const { runOn } = route.request().postDataJSON() as { runOn: string | null };
    await route.fulfill({ json: await tellOfTask(page, board, taskOf(route), () => ({ runOn })) });
  });
  await page.route("**/api/tasks/*/session-launch-options*", async (route) => {
    const options = (await (await route.fetch()).json()) as SessionLaunchOptions;
    const runOn = board.told.get(taskOf(route))?.runOn;
    const machine = FEW.find((_, i) => runOn === `demo-${i}`) ?? FEW[1]!;
    await route.fulfill({
      json: {
        ...options,
        clis: options.clis.map(({ harness }) => ({ harness, available: true, path: `/usr/bin/${harness}` })),
        workspaceRoot: "~/storefront",
        isRepo: true,
        branches: ["main", "origin/main"],
        defaultBaseRef: "main",
        machine: { name: machine.name },
      } satisfies SessionLaunchOptions,
    });
  });
  await page.route("**/api/tasks/*/sessions", async (route) => {
    const id = taskOf(route);
    const link = sessionOn(3, id, { harness: "claude-code" });
    const result = { command: "claude", cwd: link.ref.cwd, branch: "apple-pay", linkId: link.id };
    await route.fulfill({
      status: 201,
      json: { ...result, detached: { machine: FEW[3]!.name, tmux: "apple-pay" } } satisfies StartSessionResult,
    });
    await tellOfTask(page, board, id, () => ({ links: [link] }));
  });
}

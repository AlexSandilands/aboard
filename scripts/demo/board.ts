/// <reference lib="dom" />
/** The example board the take is made of: the showcase seed, rearranged over REST, and what the page is told besides. */
import type {
  BoardSnapshot,
  FleetResponse,
  Machine,
  SailActiveRun,
  SailScopeEntry,
  TaskSummary,
} from "../../packages/contracts/src/index.ts";
import type { Page } from "playwright";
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
const LANES = ["payments-api", "mobile-app", "docs-site", "storefront"];
const RUNS_ON = [2, 0, 3, 1];

export interface Board {
  call: Call;
  /** This computer, as it joined the sandbox. */
  machine: Machine;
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
  const { machines } = await call<FleetResponse>("GET", "/api/fleet");
  return {
    call,
    machine: machines[0]!,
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

/**
 * What only the page is told: Sail is on (on the server it stays off, so that no agent can start), the cards are of
 * different ages, and the machine is a made-up one, as this computer joins under its own name.
 */
export async function dressPage(page: Page, real: Machine, machines: readonly Sketch[] = FEW): Promise<void> {
  const workstation = FEW.findIndex((m) => m.name === "Workstation");
  /** This computer, wherever a task says it ran or runs there, by its id, its name and its letter. */
  const renames: [string, string][] = [
    [JSON.stringify(real.id), JSON.stringify(`demo-${workstation}`)],
    [`"machineName":${JSON.stringify(real.name)}`, `"machineName":"Workstation"`],
    [`"prefix":${JSON.stringify(real.prefix)}`, `"prefix":"W"`],
    [`"numberPrefix":${JSON.stringify(real.prefix)}`, `"numberPrefix":"W"`],
  ];
  const renamed = (json: string) => renames.reduce((text, [from, to]) => text.replaceAll(from, to), json);

  await page.route("**/api/tasks/*", async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const response = await route.fetch();
    await route.fulfill({ response, body: renamed(await response.text()) });
  });
  // The first page to open offers its time zone, and shows a notice over the board once the server takes it.
  await page.route("**/api/settings/time-zone", (route) => route.abort());
  await page.route("**/api/fleet", async (route) => {
    await route.fulfill({ json: fleetOf(machines, (await (await route.fetch()).json()) as FleetResponse) });
  });
  await page.route("**/api/sail/projects/*", async (route) => {
    const entries = (await (await route.fetch()).json()) as SailScopeEntry[];
    await route.fulfill({ json: entries.map((e) => (SHOWN_ON.has(e.automation) ? { ...e, enabled: true } : e)) });
  });
  await page.route("**/api/board", async (route) => {
    const board = JSON.parse(renamed(await (await route.fetch()).text())) as BoardSnapshot;
    const aged = (i: number) => new Date(Date.now() - AGES_MIN[i % AGES_MIN.length]! * 60_000).toISOString();
    const tasks = board.tasks.map((t, i) => ({ ...t, updatedAt: aged(i), statusChangedAt: aged(i) }));
    const projects = board.projects
      .map((p) => {
        const lane = LANES.indexOf(p.title);
        return lane < 0 ? p : { ...p, runOn: `demo-${RUNS_ON[lane]}`, position: `a${lane}` };
      })
      .toSorted((a, b) => (a.position < b.position ? -1 : 1));
    await route.fulfill({ json: { ...board, projects, tasks } });
  });
  await page.addInitScript((swaps) => {
    const streams: EventSource[] = [];
    window.demoStreams = streams;
    window.EventSource = class extends EventSource {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init);
        streams.push(this);
        // Heard before the app's own listener, which gets it renamed instead.
        this.addEventListener("message", (event) => {
          const data = swaps.reduce((text, [from, to]) => text.replaceAll(from, to), event.data as string);
          if (data === event.data) return;
          event.stopImmediatePropagation();
          this.dispatchEvent(new MessageEvent("message", { data }));
        });
      }
    };
  }, renames);
}

/** Tells the page, as the server would, that Sail is at work starting these tasks. */
export async function showSailStarting(page: Page, tasks: readonly TaskSummary[]): Promise<void> {
  const at = new Date().toISOString();
  const active = tasks.map((t): SailActiveRun => ({
    id: `demo-${t.id}`,
    automation: "start_planned",
    taskId: t.id,
    projectId: t.projectId,
    status: "running",
    summary: `start ${t.title}`,
    createdAt: at,
    startedAt: at,
    runner: "headless",
    machine: null,
    checksOnly: false,
    epicId: t.parent?.id ?? null,
  }));
  const data = JSON.stringify({ type: "sail.changed", sail: { paused: false, active } });
  await page.evaluate((message) => {
    window.demoStreams!.at(-1)!.dispatchEvent(new MessageEvent("message", { data: message }));
  }, data);
}

/**
 * `pnpm sandbox:measure`: what the running sandbox's Cortex uses by itself, sampled over a while and printed as one
 * table (docs/architecture.md#measuring). Only ever a sandbox's, never the Cortex the user runs. Start one with:
 *
 *   pnpm sandbox --prod --pollers --boards --runner --inspect --seed large --bundle
 *
 *   pnpm sandbox:measure [--seconds 120]    memory, processor, heap, file reads and stalls over that long
 *   pnpm sandbox:measure --busy             the same while five agents work: a step, a note or a look at their task every 2 s
 *   pnpm sandbox:measure --windows 2        with that many windows open on the board
 *   pnpm sandbox:measure --planned 26       after adding that many Planned tasks that may run on two of the machines
 *   pnpm sandbox:measure --flood 100        while that many reads come in a second, each given up on after 1 s: where each Planned
 *                                           task would go, asked one at a time, as the windows of an older version do
 *   pnpm sandbox:measure --reconnect        stops the sandbox's `--machines` for 50 s and lets them all come back at once,
 *                                           then measures from there: how long until each is connected again (not on Windows)
 *   pnpm sandbox:measure --profile <file>   also writes a CPU profile of the same time, to open in DevTools
 *   pnpm sandbox:measure --heap <file>      also writes a heap snapshot at the end
 *
 * Reads the process through its inspector, so it works on every OS; bytes read come from /proc, so on Linux only.
 */
import { spawnSync } from "node:child_process";
import { createWriteStream, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { CONNECTION_PATH } from "@repo/contracts";
import { WebSocket } from "ws";
import { startFlood, timeOfHealth } from "../src/test/flood.ts";
import { pauseProcesses } from "./pauseProcesses.ts";

const EVERY_MS = 1_000;

const { values } = parseArgs({
  args: process.argv.slice(2).filter((arg) => arg !== "--"),
  options: {
    seconds: { type: "string", default: "120" },
    busy: { type: "boolean", default: false },
    windows: { type: "string", default: "0" },
    planned: { type: "string", default: "0" },
    flood: { type: "string", default: "0" },
    reconnect: { type: "boolean", default: false },
    profile: { type: "string" },
    heap: { type: "string" },
  },
});
const seconds = Number(values.seconds);
const windows = Number(values.windows);
const planned = Number(values.planned);
const flood = Number(values.flood);
/** pnpm runs this in the server's folder; a file is named from where it was called. */
const fileAt = (path: string) => resolve(process.env.INIT_CWD ?? process.cwd(), path);

function fail(message: string): never {
  console.error(`[measure] ${message}`);
  process.exit(1);
}
if (!(seconds > 0)) fail("--seconds takes a number");
if (!(windows >= 0) || !(planned >= 0) || !(flood >= 0)) fail("--windows, --planned and --flood take a number");
if (values.reconnect && process.platform === "win32") fail("--reconnect stops processes with a signal Windows has not");

/** The running sandbox, which has an inspector: asked of the sandbox itself, so nothing else can be measured. */
interface Sandbox {
  inspectPort: number;
  serverPort: number;
  url: string;
  home: string;
  machines: { pid: number; port: number }[];
}

function runningSandbox(): Sandbox {
  const script = fileURLToPath(new URL("./sandbox.ts", import.meta.url));
  const { stdout } = spawnSync(process.execPath, ["--import", "tsx", script, "status"], { encoding: "utf8" });
  const json = /SANDBOX_READY (\{.*\})/.exec(stdout)?.[1];
  const found = json ? (JSON.parse(json) as Partial<Sandbox> & { mode: string }) : null;
  const { inspectPort } = found ?? {};
  if (!found?.serverPort || !found.url || !found.home || !inspectPort || found.mode !== "isolated")
    fail("no sandbox with an inspector is running: start one with `pnpm sandbox --inspect` and wait for it");
  const machines = found.machines ?? [];
  if (values.reconnect && machines.length === 0) fail("--reconnect needs a sandbox started with --machines <n>");
  return { inspectPort, serverPort: found.serverPort, url: found.url, home: found.home, machines };
}

type Call = <T>(method: string, path: string, body?: object) => Promise<T>;
const callAt =
  (serverPort: number): Call =>
  async <T>(method: string, path: string, body?: object): Promise<T> => {
    const server = `http://127.0.0.1:${serverPort}`;
    const res = await fetch(`${server}/api${path}`, {
      method,
      // As from a page of the Cortex: some of it only the owner may change.
      headers: { "content-type": "application/json", origin: server },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!res.ok) fail(`${method} ${path} answered ${res.status}: ${await res.text()}`);
    return (await res.json()) as T;
  };

interface ShownMachine {
  id: string;
  name: string;
  connection: string;
}

/** Planned tasks of a project that may run on two of the machines, so which one each goes to is Cortex's pick. */
async function addPlanned(call: Call, home: string, count: number): Promise<void> {
  const { machines } = await call<{ machines: ShownMachine[] }>("GET", "/fleet");
  const two = machines.filter((m) => m.connection === "connected").slice(-2);
  if (two.length < 2) fail("--planned needs two connected machines: start the sandbox with --machines <n>");
  // Measured with before: the same project, topped up.
  const board = await call<{ projects: { id: string; title: string }[]; tasks: { projectId: string }[] }>(
    "GET",
    "/board",
  );
  const title = "Runs on two";
  const repository = "github.com/acme/runs-on-two";
  const project =
    board.projects.find((p) => p.title === title) ??
    (await call<{ id: string }>("POST", "/projects", { title, repository }));
  const there = board.tasks.filter((t) => t.projectId === project.id).length;
  // Both are on this computer, so one checkout does for both.
  const folder = join(home, "runs-on-two");
  spawnSync("git", ["init", "-q", folder]);
  spawnSync("git", ["-C", folder, "remote", "add", "origin", `https://${repository}.git`]);
  for (const { id } of two) await call("PUT", `/fleet/${id}/projects/${project.id}`, { path: folder });
  await call("PATCH", `/projects/${project.id}`, { runOn: `only:${two.map((m) => m.id).join(",")}` });
  for (let i = there + 1; i <= count; i++) {
    await call("POST", "/tasks", {
      projectId: project.id,
      title: `Planned task ${i}`,
      plan: { phases: [{ title: "Do it", steps: [{ title: "Do it" }] }] },
    });
  }
}

/** Browser windows on the board, as the user has them open; Playwright keeps each of them visible. */
async function openWindows(url: string, count: number): Promise<() => Promise<void>> {
  const { chromium } = await import("playwright");
  const browser = await chromium.launch();
  for (let i = 0; i < count; i++) {
    const page = await (await browser.newContext({ viewport: { width: 1600, height: 1000 } })).newPage();
    // Not until everything has loaded: a busy server may take longer than that for some of it.
    await page.goto(url, { waitUntil: "commit", timeout: 120_000 });
  }
  // Until what each asks for as it opens has come.
  await sleep(10_000);
  return () => browser.close();
}

const FLOOD_GIVES_UP_MS = 1_000;

/** Floods the Cortex with `perSecond` reads, one for each Planned task in turn. */
async function floodPicks(call: Call, port: number, perSecond: number) {
  const { tasks } = await call<{ tasks: { id: string; kind: string; status: string }[] }>("GET", "/board");
  const paths = tasks
    .filter((task) => task.kind !== "epic" && task.status === "planned")
    .map((task) => `/api/tasks/${task.id}/machine-pick`);
  if (paths.length === 0) fail("--flood needs Planned tasks: add some with --planned <n>");
  return startFlood({ port, paths, perSecond, giveUpMs: FLOOD_GIVES_UP_MS });
}

/** Asks each runner whether it is connected, until stopped, and says how many of them weren't at some point. */
function watchConnections(machines: Sandbox["machines"]): () => Promise<number> {
  const stopped = new AbortController();
  const lost = new Set<number>();
  const done = (async () => {
    while (!stopped.signal.aborted) {
      await Promise.all(
        machines.map(async ({ port }) => {
          if ((await connectionOf(port)) !== "connected") lost.add(port);
        }),
      );
      await sleep(HEALTH_EVERY_MS);
    }
  })();
  return async () => {
    stopped.abort();
    await done;
    return lost.size;
  };
}

/** What a runner says of its connection to Cortex. Asked of it, as Cortex's own answers would be part of what is measured. */
const connectionOf = async (port: number): Promise<string | null> => {
  const said = (await fetch(`http://127.0.0.1:${port}${CONNECTION_PATH}`)
    .then((res) => res.json())
    .catch(() => null)) as { state?: string } | null;
  return said?.state ?? null;
};

const STOPPED_MS = 50_000;
const HEALTH_EVERY_MS = 250;

/**
 * Asks for `/api/health` as a host does, on a new connection each time, until stopped. Says how long each answer took in ms, the
 * slowest last, and how often there was none: refused, dropped or not in time.
 */
function watchHealth(serverPort: number): () => Promise<{ took: number[]; failed: number }> {
  const stopped = new AbortController();
  const took: number[] = [];
  let failed = 0;
  const done = (async () => {
    while (!stopped.signal.aborted) {
      await timeOfHealth(serverPort).then(
        (ms) => void took.push(ms),
        () => void (failed += 1),
      );
      await sleep(HEALTH_EVERY_MS);
    }
  })();
  return async () => {
    stopped.abort();
    await done;
    return { took: took.toSorted((a, b) => a - b), failed };
  };
}

const AGENTS = 5;
const AGENT_EVERY_MS = 2_000;

/** Five agents at work on the sandbox's board, until stopped: what each does is what an agent's calls come down to. */
async function startAgents(call: Call): Promise<() => Promise<void>> {
  type Task = { id: string; kind: string; status: string; phases: { steps: { id: string }[] }[] };
  const tasks = (await call<{ tasks: Task[] }>("GET", "/board")).tasks.filter(
    // The large example has none in progress; those in review are on a machine too.
    (t) => t.kind !== "epic" && (t.status === "in_progress" || t.status === "review"),
  );
  if (tasks.length < AGENTS)
    fail(`the sandbox has only ${tasks.length} tasks agents work on: start it with --seed large`);
  const stopped = new AbortController();
  const agents = tasks.slice(0, AGENTS).map(async ({ id }, agent) => {
    const steps = (await call<Task>("GET", `/tasks/${id}`)).phases.flatMap((p) => p.steps);
    await sleep((agent * AGENT_EVERY_MS) / AGENTS);
    for (let turn = 0; !stopped.signal.aborted; turn++) {
      const step = steps[Math.floor(turn / 3) % steps.length];
      if (turn % 3 === 2) await call("GET", `/tasks/${id}`);
      else if (step) await call("PATCH", `/steps/${step.id}`, { status: turn % 3 === 0 ? "in_progress" : "done" });
      if (turn % 10 === 9) await call("POST", `/tasks/${id}/notes`, { text: `Turn ${turn}` });
      await sleep(AGENT_EVERY_MS);
    }
  });
  return async () => {
    stopped.abort();
    await Promise.all(agents);
  };
}

/** The few calls of the inspector protocol this needs. */
async function connect(port: number) {
  const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as {
    webSocketDebuggerUrl: string;
  }[];
  const socket = new WebSocket(targets[0]!.webSocketDebuggerUrl, { maxPayload: 2 ** 31 - 1 });
  await new Promise<void>((opened, reject) => {
    socket.once("open", opened);
    socket.once("error", reject);
  });
  const waiting = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  let onChunk: (chunk: string) => void = () => {};
  socket.on("message", (data: Buffer) => {
    const message = JSON.parse(data.toString()) as {
      id?: number;
      result?: unknown;
      error?: { message: string };
      method?: string;
      params?: { chunk?: string };
    };
    if (message.method === "HeapProfiler.addHeapSnapshotChunk") onChunk(message.params!.chunk!);
    const caller = message.id === undefined ? undefined : waiting.get(message.id);
    if (!caller) return;
    waiting.delete(message.id!);
    if (message.error) caller.reject(new Error(message.error.message));
    else caller.resolve(message.result);
  });
  let last = 0;
  const call = <T>(method: string, params: object = {}): Promise<T> =>
    new Promise((answer, reject) => {
      last += 1;
      waiting.set(last, { resolve: answer as (value: unknown) => void, reject });
      socket.send(JSON.stringify({ id: last, method, params }));
    });
  return {
    call,
    async evaluate<T>(expression: string): Promise<T> {
      const answer = await call<{ result: { value: T }; exceptionDetails?: { text: string } }>("Runtime.evaluate", {
        expression,
        returnByValue: true,
      });
      if (answer.exceptionDetails) throw new Error(answer.exceptionDetails.text);
      return answer.result.value;
    },
    onChunk: (listener: (chunk: string) => void) => (onChunk = listener),
    close: () => socket.close(),
  };
}

interface Sample {
  pid: number;
  /** Microseconds of processor time since the start of the process. */
  cpu: number;
  rss: number;
  heapUsed: number;
  external: number;
  /** Longest and 99th percentile wait of the event loop since the measuring began, in ms. */
  longest: number;
  p99: number;
}

const START = `(() => {
  const { monitorEventLoopDelay } = process.getBuiltinModule("node:perf_hooks");
  globalThis.__measure = monitorEventLoopDelay({ resolution: 10 });
  globalThis.__measure.enable();
  // Every request by its path, ids left out, and how many the browser gave up on before they were answered.
  const requests = (globalThis.__requests = {});
  globalThis.__onRequest = ({ request, response }) => {
    const path = request.method + " " + request.url.split("?")[0]
      .replace(/^\\/b\\/[^/]+/, "")
      .replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ":id");
    const counted = (requests[path] ??= { count: 0, givenUp: 0 });
    counted.count++;
    response.once("close", () => { if (!response.writableFinished) counted.givenUp++; });
  };
  process.getBuiltinModule("node:diagnostics_channel").subscribe("http.server.request.start", globalThis.__onRequest);
  return true;
})()`;
const REQUESTS = `(() => {
  process.getBuiltinModule("node:diagnostics_channel").unsubscribe("http.server.request.start", globalThis.__onRequest);
  return globalThis.__requests;
})()`;
const SAMPLE = `(() => {
  const { user, system } = process.cpuUsage();
  const { rss, heapUsed, external } = process.memoryUsage();
  const loop = globalThis.__measure;
  return { pid: process.pid, cpu: user + system, rss, heapUsed, external, longest: loop.max / 1e6, p99: loop.percentile(99) / 1e6 };
})()`;

/** Bytes the process asked to read so far, cached or not; null where the OS doesn't say. */
function bytesRead(pid: number): number | null {
  try {
    return Number(/^rchar: (\d+)/m.exec(readFileSync(`/proc/${pid}/io`, "utf8"))![1]);
  } catch {
    return null;
  }
}

const sandbox = runningSandbox();
const inspector = await connect(sandbox.inspectPort);
const call = callAt(sandbox.serverPort);
if (planned > 0) await addPlanned(call, sandbox.home, planned);
const closeWindows = windows > 0 ? await openWindows(sandbox.url, windows) : null;
const stopAgents = values.busy ? await startAgents(call) : null;
/** When each machine was seen connected again after `--reconnect`, in seconds from when they went on. */
let backAfter: Promise<string> | null = null;
let letGoOn: (() => void) | null = null;
if (values.reconnect) {
  letGoOn = pauseProcesses(sandbox.machines.map((m) => m.pid));
  console.log(`[measure] ${sandbox.machines.length} machines stopped for ${STOPPED_MS / 1000} s`);
  await sleep(STOPPED_MS);
}
await inspector.evaluate(START);
const healthTook = watchHealth(sandbox.serverPort);
const connectionsLost = flood > 0 && sandbox.machines.length > 0 ? watchConnections(sandbox.machines) : null;
const flooding = flood > 0 ? await floodPicks(call, sandbox.serverPort, flood) : null;
if (values.profile) {
  await inspector.call("Profiler.enable");
  await inspector.call("Profiler.start");
}
if (letGoOn) {
  letGoOn();
  const wentOn = performance.now();
  backAfter = (async () => {
    const waiting = new Set(sandbox.machines.map((m) => m.port));
    // A runner that hasn't noticed yet still says it is connected: ask once they have had time to.
    await sleep(500);
    while (waiting.size > 0 && performance.now() - wentOn < seconds * 1000) {
      for (const port of waiting) {
        if ((await connectionOf(port)) === "connected") waiting.delete(port);
      }
      if (waiting.size > 0) await sleep(250);
    }
    const all = sandbox.machines.length;
    return waiting.size === 0
      ? `all ${all} after ${((performance.now() - wentOn) / 1000).toFixed(1)} s`
      : `${all - waiting.size} of ${all}`;
  })();
}
const first = await inspector.evaluate<Sample>(SAMPLE);
const readBefore = bytesRead(first.pid);
const from = performance.now();
const samples: Sample[] = [first];
while (performance.now() - from < seconds * 1000) {
  await sleep(EVERY_MS);
  samples.push(await inspector.evaluate<Sample>(SAMPLE));
}
const took = (performance.now() - from) / 1000;
const final = samples.at(-1)!;
const readAfter = bytesRead(first.pid);
await stopAgents?.();
const back = await backAfter;
const lost = await connectionsLost?.();
const health = await healthTook();
const flooded = await flooding?.stop();
const requests = await inspector.evaluate<Record<string, { count: number; givenUp: number }>>(REQUESTS);
if (values.profile) {
  const { profile } = await inspector.call<{ profile: object }>("Profiler.stop");
  writeFileSync(fileAt(values.profile), JSON.stringify(profile));
}
// What is held on to, rather than what the last collection left lying around.
await inspector.call("HeapProfiler.collectGarbage");
const { heapUsed: live } = await inspector.evaluate<Sample>(SAMPLE);
if (values.heap) {
  const out = createWriteStream(fileAt(values.heap));
  inspector.onChunk((chunk) => out.write(chunk));
  await inspector.call("HeapProfiler.takeHeapSnapshot", { reportProgress: false });
  await new Promise<void>((written) => out.end(written));
}
await inspector.evaluate("globalThis.__measure.disable(), delete globalThis.__measure");
inspector.close();
await closeWindows?.();

const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
const inMs = (value: number | undefined) => (value === undefined ? "none" : `${value.toFixed(0)} ms`);
const average = (of: (sample: Sample) => number) => samples.reduce((sum, s) => sum + of(s), 0) / samples.length;
const rows: [string, string][] = [
  ["Memory, average", mb(average((s) => s.rss))],
  ["Memory, highest", mb(Math.max(...samples.map((s) => s.rss)))],
  ["Heap in use, average", mb(average((s) => s.heapUsed))],
  ["Heap in use after a collection", mb(live)],
  ["Outside the heap, average", mb(average((s) => s.external))],
  ["Processor", `${((final.cpu - first.cpu) / 1e4 / took).toFixed(2)}% of a core`],
  [
    "File reads",
    readBefore === null || readAfter === null ? "not known here" : `${mb((readAfter - readBefore) / took)}/s`,
  ],
  ["Event loop, longest wait", `${final.longest.toFixed(0)} ms`],
  ["Event loop, 99th percentile", `${final.p99.toFixed(0)} ms`],
  ["/api/health, median answer", inMs(health.took[Math.floor(health.took.length / 2)])],
  ["/api/health, slowest answer", inMs(health.took.at(-1))],
  ["/api/health, no answer", `${health.failed} of ${health.failed + health.took.length}`],
  ...(flooded
    ? ([
        ["Reads of the flood answered", `${flooded.answered} of ${flooded.asked}`],
        ["Reads of the flood refused, as too many wait", `${flooded.refused}`],
        ["Reads of the flood that failed otherwise", `${flooded.failed}`],
      ] satisfies [string, string][])
    : []),
  ...(lost === undefined
    ? []
    : [["Machines that lost their connection", `${lost} of ${sandbox.machines.length}`] satisfies [string, string]]),
  ...(back ? [["Machines connected again", back] as [string, string]] : []),
];
const conditions = [
  ...(values.busy ? [`${AGENTS} agents working`] : []),
  ...(sandbox.machines.length > 0 ? [`${sandbox.machines.length} machines`] : []),
  ...(windows > 0 ? [`${windows} windows`] : []),
  ...(planned > 0 ? [`${planned} Planned tasks on two machines`] : []),
  ...(flood > 0 ? [`${flood} reads a second given up on after ${FLOOD_GIVES_UP_MS / 1000} s`] : []),
  ...(values.reconnect ? ["all back at once"] : []),
];
console.log(`\n| ${[`Over ${Math.round(took)} s`, ...conditions].join(", ")} | |\n| --- | --- |`);
for (const [name, value] of rows) console.log(`| ${name} | ${value} |`);

const byCount = Object.entries(requests)
  .filter(([path]) => path !== "GET /api/health")
  .toSorted(([, a], [, b]) => b.count - a.count);
if (byCount.length > 0) {
  const total = byCount.reduce((sum, [, r]) => sum + r.count, 0);
  const givenUp = byCount.reduce((sum, [, r]) => sum + r.givenUp, 0);
  console.log(`\n| Requests | A minute | Given up by the browser |\n| --- | --- | --- |`);
  const minute = (count: number) => ((count / took) * 60).toFixed(0);
  console.log(`| All ${total} | ${minute(total)} | ${givenUp} |`);
  for (const [path, r] of byCount.slice(0, 12)) console.log(`| ${path} | ${minute(r.count)} | ${r.givenUp} |`);
}

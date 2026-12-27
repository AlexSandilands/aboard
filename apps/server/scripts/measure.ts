/**
 * `pnpm sandbox:measure`: what the running sandbox's Cortex uses by itself, sampled over a while and printed as one
 * table (docs/architecture.md#measuring). Only ever a sandbox's, never the Cortex the user runs. Start one with:
 *
 *   pnpm sandbox --prod --pollers --boards --runner --inspect --seed large --bundle
 *
 *   pnpm sandbox:measure [--seconds 120]    memory, processor, heap, file reads and stalls over that long
 *   pnpm sandbox:measure --busy             the same while five agents work: a step, a note or a look at their task every 2 s
 *   pnpm sandbox:measure --profile <file>   also writes a CPU profile of the same time, to open in DevTools
 *   pnpm sandbox:measure --heap <file>      also writes a heap snapshot at the end
 *
 * Reads the process through its inspector, so it works on every OS; bytes read come from /proc, so on Linux only.
 */
import { spawnSync } from "node:child_process";
import { createWriteStream, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { WebSocket } from "ws";

const EVERY_MS = 1_000;

const { values } = parseArgs({
  args: process.argv.slice(2).filter((arg) => arg !== "--"),
  options: {
    seconds: { type: "string", default: "120" },
    busy: { type: "boolean", default: false },
    profile: { type: "string" },
    heap: { type: "string" },
  },
});
const seconds = Number(values.seconds);
/** pnpm runs this in the server's folder; a file is named from where it was called. */
const fileAt = (path: string) => resolve(process.env.INIT_CWD ?? process.cwd(), path);

function fail(message: string): never {
  console.error(`[measure] ${message}`);
  process.exit(1);
}
if (!(seconds > 0)) fail("--seconds takes a number");

/** The running sandbox, which has an inspector: asked of the sandbox itself, so nothing else can be measured. */
function runningSandbox(): { inspectPort: number; serverPort: number } {
  const script = fileURLToPath(new URL("./sandbox.ts", import.meta.url));
  const { stdout } = spawnSync(process.execPath, ["--import", "tsx", script, "status"], { encoding: "utf8" });
  const json = /SANDBOX_READY (\{.*\})/.exec(stdout)?.[1];
  const found = json ? (JSON.parse(json) as { inspectPort?: number; serverPort: number; mode: string }) : null;
  const { inspectPort } = found ?? {};
  if (!found || !inspectPort || found.mode !== "isolated")
    fail("no sandbox with an inspector is running: start one with `pnpm sandbox --inspect` and wait for it");
  return { inspectPort, serverPort: found.serverPort };
}

const AGENTS = 5;
const AGENT_EVERY_MS = 2_000;

/** Five agents at work on the sandbox's board, until stopped: what each does is what an agent's calls come down to. */
async function startAgents(serverPort: number): Promise<() => Promise<void>> {
  const call = async <T>(method: string, path: string, body?: object): Promise<T> => {
    const res = await fetch(`http://127.0.0.1:${serverPort}/api${path}`, {
      method,
      headers: { "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!res.ok) fail(`${method} ${path} answered ${res.status}: ${await res.text()}`);
    return (await res.json()) as T;
  };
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
  return true;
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
const stopAgents = values.busy ? await startAgents(sandbox.serverPort) : null;
await inspector.evaluate(START);
if (values.profile) {
  await inspector.call("Profiler.enable");
  await inspector.call("Profiler.start");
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

const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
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
];
console.log(`\n| Over ${Math.round(took)} s${values.busy ? `, ${AGENTS} agents working` : ""} | |\n| --- | --- |`);
for (const [name, value] of rows) console.log(`| ${name} | ${value} |`);

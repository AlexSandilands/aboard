import { HOSTED_RUNNER_JOIN_PATH, HOSTED_RUNNER_PATH, type HostedRunnerStatus } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { createThisComputer, joinQuestion, type ThisComputerQuestion } from "./thisComputer.ts";

const LOCAL = "http://127.0.0.1:4317";
const CORTEX = "https://cortex.example.com";

const runner = (over: Partial<HostedRunnerStatus> = {}): HostedRunnerStatus => ({
  service: false,
  enabled: false,
  bind: "loopback",
  state: "off",
  error: null,
  port: 4318,
  url: null,
  tailscaleUrl: null,
  instanceId: "3f0c7c1e-5f43-4b8e-9d1a-2f4f7d1b9a10",
  name: "bridge",
  board: null,
  notConnected: null,
  heldTasks: 0,
  runsInFlight: 0,
  ...over,
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function setup(opts: { status?: HostedRunnerStatus; join?: Response; answer?: boolean; local?: string | null } = {}) {
  const calls: Array<{ url: string; body: unknown }> = [];
  const asked: ThisComputerQuestion[] = [];
  let release: (() => void) | null = null;
  const computer = createThisComputer({
    localUrl: () => (opts.local === undefined ? LOCAL : opts.local),
    localProblem: () => "Port 4317 is taken.\n\n[server] listen EADDRINUSE 127.0.0.1:4317",
    cortexUrl: () => CORTEX,
    fetch: (url, init) => {
      calls.push({ url, body: init?.body ? JSON.parse(init.body as string) : null });
      if (url === `${LOCAL}${HOSTED_RUNNER_PATH}`) return Promise.resolve(json(opts.status ?? runner()));
      if (url === `${LOCAL}${HOSTED_RUNNER_JOIN_PATH}`) {
        return Promise.resolve(
          opts.join ??
            json(
              runner({
                enabled: true,
                state: "running",
                board: {
                  name: "Cortex",
                  instanceId: "8d7c2b6e-4a1f-4c3e-9b2d-1e0f9a8b7c6d",
                  pairedAt: null,
                  lastUsedAt: null,
                },
                notConnected: "connecting",
              }),
            ),
        );
      }
      return Promise.reject(new Error(`unexpected ${url}`));
    },
    ask: (question) => {
      asked.push(question);
      if (opts.answer !== undefined) return Promise.resolve(opts.answer);
      return new Promise<boolean>((resolve) => (release = () => resolve(true)));
    },
  });
  return { computer, calls, asked, release: () => release?.() };
}

describe("Use this computer", () => {
  it("asks in the app's own dialog, naming the Cortex, and joins the app's address with the code", async () => {
    const { computer, calls, asked } = setup({ answer: true });
    const result = await computer.use(" K7P4-9QXM ");
    expect(result).toMatchObject({ outcome: "joined", computer: { board: { name: "Cortex" } } });
    expect(asked[0]?.message).toBe("Let cortex.example.com run tasks on this computer?");
    expect(asked[0]?.detail).toContain(CORTEX);
    expect(calls.at(-1)).toEqual({
      url: `${LOCAL}${HOSTED_RUNNER_JOIN_PATH}`,
      body: { url: CORTEX, code: "K7P4-9QXM" },
    });
    // Only this computer's server is asked, and never with an address the page chose.
    expect(calls.every((call) => call.url.startsWith(LOCAL))).toBe(true);
  });

  it("changes nothing when the user says no", async () => {
    const { computer, calls } = setup({ answer: false });
    expect(await computer.use("K7P4-9QXM")).toEqual({ outcome: "declined" });
    expect(calls.map((call) => call.url)).toEqual([`${LOCAL}${HOSTED_RUNNER_PATH}`]);
  });

  it("shows one dialog at a time to a page that asks by itself", async () => {
    const { computer, asked, release } = setup();
    const first = computer.use("K7P4-9QXM");
    await expect.poll(() => asked.length).toBe(1);
    expect(await computer.use("K7P4-9QXM")).toMatchObject({
      outcome: "failed",
      error: expect.stringMatching(/asking/),
    });
    release();
    expect(await first).toMatchObject({ outcome: "joined" });
    expect(asked).toHaveLength(1);
  });

  it("refuses, without asking, when the runner works for a board already", async () => {
    const status = runner({
      board: { name: "desk", instanceId: "8d7c2b6e-4a1f-4c3e-9b2d-1e0f9a8b7c6d", pairedAt: null, lastUsedAt: null },
    });
    const { computer, asked } = setup({ status, answer: true });
    expect(await computer.use("K7P4-9QXM")).toMatchObject({
      outcome: "failed",
      error: expect.stringContaining("desk"),
    });
    expect(asked).toHaveLength(0);
  });

  it("says why when the server refuses the code, or isn't running", async () => {
    const refused = json({ error: { code: "VALIDATION", message: "That code doesn't work." } }, 400);
    expect(await setup({ join: refused, answer: true }).computer.use("K7P4-9QXM")).toEqual({
      outcome: "failed",
      error: "That code doesn't work.",
    });
    const off = setup({ local: null, answer: true });
    // The first line of why, as a sentence of its own: the page shows it as it is.
    const why = "This computer's server isn't running: Port 4317 is taken.";
    expect(await off.computer.use("K7P4-9QXM")).toEqual({ outcome: "failed", error: why });
    expect(await off.computer.read()).toMatchObject({ status: "stopped", error: why });
  });

  it("refuses what isn't a code before asking", async () => {
    const { computer, asked } = setup({ answer: true });
    expect(await computer.use("x".repeat(41))).toMatchObject({ outcome: "failed" });
    expect(await computer.use(42)).toMatchObject({ outcome: "failed" });
    expect(asked).toHaveLength(0);
  });

  it("names the runner in the question when it has a name", () => {
    const question = joinQuestion(CORTEX, {
      status: "ok",
      instanceId: null,
      name: "bridge",
      board: null,
      notConnected: null,
      error: null,
    });
    expect(question.detail).toContain("(bridge)");
    expect(question.confirm).toBe("Use this computer");
  });
});
